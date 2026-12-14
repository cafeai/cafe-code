import {
  isCodexNativeRetryWarningPayload,
  ApprovalRequestId,
  DEFAULT_RUNTIME_MODE,
  type ChatAttachment,
  type OrchestrationEvent,
  type ThreadForkMessageCutoff,
  type MessageId,
  RuntimeSubagentPresentation,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ThreadId,
  type TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import {
  copyVisualizationHistory,
  reconcileVisualizationHistory,
} from "../../visualizations/history.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { materializedSubagentLimitFields } from "../sessionSubagentLimits.ts";

import { toPersistenceSqlError, type ProjectionRepositoryError } from "../../persistence/Errors.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { ProjectionPendingApprovalRepository } from "../../persistence/Services/ProjectionPendingApprovals.ts";
import { ProjectionProjectRepository } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionStateRepository } from "../../persistence/Services/ProjectionState.ts";
import {
  type ProjectionThreadActivity,
  ProjectionThreadActivityRepository,
} from "../../persistence/Services/ProjectionThreadActivities.ts";
import {
  type ProjectionThreadMessage,
  ProjectionThreadMessageRepository,
} from "../../persistence/Services/ProjectionThreadMessages.ts";
import {
  type ProjectionThreadProposedPlan,
  ProjectionThreadProposedPlanRepository,
} from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionRepository } from "../../persistence/Services/ProjectionThreadSessions.ts";
import {
  type ProjectionTurn,
  type ProjectionTurnById,
  ProjectionTurnRepository,
} from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionPendingApprovalRepositoryLive } from "../../persistence/Layers/ProjectionPendingApprovals.ts";
import { ProjectionProjectRepositoryLive } from "../../persistence/Layers/ProjectionProjects.ts";
import { ProjectionStateRepositoryLive } from "../../persistence/Layers/ProjectionState.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepositoryLive } from "../../persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlanRepositoryLive } from "../../persistence/Layers/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionRepositoryLive } from "../../persistence/Layers/ProjectionThreadSessions.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { ProjectionThreadRepositoryLive } from "../../persistence/Layers/ProjectionThreads.ts";
import { ServerConfig } from "../../config.ts";
import {
  clearThreadMetadataColumn,
  insertThreadGroup,
  patchThreadMetadata,
  updateThreadGroup,
} from "../../persistence/threadOrganization.ts";
import {
  clearBlockedStatesForFollowUps,
  clearThreadFollowUps,
  collectFollowUpAttachmentRelativePaths,
  countThreadFollowUps,
  deleteFollowUpItem,
  deleteThreadFollowUpState,
  pruneUnreferencedFollowUpAttachments,
  readFollowUpItem,
  readThreadFollowUpState,
  setFollowUpItemBlocked,
  setFollowUpQueuePaused,
  upsertFollowUpItem,
} from "../../persistence/threadFollowUpQueue.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import {
  attachmentRelativePath,
  parseAttachmentIdFromRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import { isStaleProvisionalSessionReplay } from "../sessionLifecycle.ts";
import { readFileAttachmentOwner } from "../../fileAttachmentStore.ts";

const encodeJsonString = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

export const ORCHESTRATION_PROJECTOR_NAMES = {
  projects: "projection.projects",
  threads: "projection.threads",
  threadMessages: "projection.thread-messages",
  threadProposedPlans: "projection.thread-proposed-plans",
  threadActivities: "projection.thread-activities",
  threadSessions: "projection.thread-sessions",
  threadGoals: "projection.thread-goals",
  threadTurns: "projection.thread-turns",
  checkpoints: "projection.checkpoints",
  pendingApprovals: "projection.pending-approvals",
} as const;

type ProjectorName =
  (typeof ORCHESTRATION_PROJECTOR_NAMES)[keyof typeof ORCHESTRATION_PROJECTOR_NAMES];

interface ProjectorDefinition {
  readonly name: ProjectorName;
  readonly apply: (
    event: OrchestrationEvent,
    attachmentSideEffects: AttachmentSideEffects,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

interface AttachmentSideEffects {
  readonly deletedThreadIds: Set<string>;
  readonly prunedThreadRelativePaths: Map<string, Set<string>>;
  readonly unreferencedRelativePaths: Set<string>;
}

const isRuntimeSubagentPresentation = Schema.is(RuntimeSubagentPresentation);

const materializeAttachmentsForProjection = Effect.fn("materializeAttachmentsForProjection")(
  (input: { readonly attachments: ReadonlyArray<ChatAttachment> }) =>
    Effect.succeed(input.attachments.length === 0 ? [] : input.attachments),
);

function extractActivityRequestId(payload: unknown): ApprovalRequestId | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const requestId = (payload as Record<string, unknown>).requestId;
  return typeof requestId === "string" ? ApprovalRequestId.make(requestId) : null;
}

function isStalePendingApprovalFailureDetail(detail: string | null): boolean {
  if (detail === null) {
    return false;
  }
  return (
    detail.includes("stale pending approval request") ||
    detail.includes("unknown pending approval request") ||
    detail.includes("unknown pending permission request")
  );
}

function isStreamingAssistantMessageEvent(event: OrchestrationEvent): boolean {
  return (
    event.type === "thread.message-sent" &&
    event.payload.role === "assistant" &&
    event.payload.streaming
  );
}

function completedAtForTerminalTurn(turn: ProjectionTurnById | undefined): string | null {
  if (turn === undefined || !isTerminalTurnState(turn.state)) {
    return null;
  }
  return turn.completedAt;
}

function maxIso(left: string | null, right: string): string {
  return left !== null && left > right ? left : right;
}

function isTerminalTurnState(
  state: ProjectionTurn["state"],
): state is Extract<ProjectionTurn["state"], "completed" | "error" | "interrupted"> {
  return state === "completed" || state === "error" || state === "interrupted";
}

function terminalSessionStatusForTurnState(
  state: Extract<ProjectionTurn["state"], "completed" | "error" | "interrupted">,
) {
  return state === "completed" ? "ready" : state;
}

function terminalSessionStatusForCheckpointStatus(status: "ready" | "missing" | "error") {
  if (status === "ready") {
    return "ready" as const;
  }
  if (status === "error") {
    return "error" as const;
  }
  return "interrupted" as const;
}

function shouldPromoteLatestTurnFromSessionSet(input: {
  readonly currentLatestTurn: Option.Option<ProjectionTurnById>;
  readonly candidateActiveTurn: Option.Option<ProjectionTurnById>;
  readonly candidateActiveTurnId: string;
  readonly sessionUpdatedAt: string;
}): boolean {
  return shouldPromoteLatestTurn({
    currentLatestTurn: input.currentLatestTurn,
    candidateTurn: input.candidateActiveTurn,
    candidateTurnId: input.candidateActiveTurnId,
    candidateObservedAt: input.sessionUpdatedAt,
  });
}

function shouldPromoteLatestTurn(input: {
  readonly currentLatestTurn: Option.Option<ProjectionTurnById>;
  readonly candidateTurn: Option.Option<ProjectionTurnById>;
  readonly candidateTurnId: string;
  readonly candidateObservedAt: string;
}): boolean {
  if (Option.isNone(input.currentLatestTurn)) {
    return true;
  }

  if (input.currentLatestTurn.value.turnId === input.candidateTurnId) {
    return true;
  }

  const candidateRequestedAt = Option.isSome(input.candidateTurn)
    ? input.candidateTurn.value.requestedAt
    : input.candidateObservedAt;

  // Provider session snapshots can arrive after a newer turn has already been
  // projected, especially during daemon handoff or backfill. The same is true
  // for checkpoint/diff reconciliation emitted after restart. A stale provider
  // event must not move the thread shell back to an older active/completed turn,
  // because that makes the renderer offer steer/interrupt or latency diagnostics
  // for a turn the provider no longer owns.
  return input.currentLatestTurn.value.requestedAt <= candidateRequestedAt;
}

function extendCompletedTurnAt(turn: ProjectionTurnById, observedAt: string): ProjectionTurnById {
  if (!isTerminalTurnState(turn.state)) {
    return turn;
  }
  return {
    ...turn,
    completedAt: maxIso(turn.completedAt, observedAt),
  };
}

function doesActivityAffectThreadShellSummary(
  activity: Extract<OrchestrationEvent, { readonly type: "thread.activity-appended" }>,
): boolean {
  switch (activity.payload.activity.kind) {
    case "approval.requested":
    case "approval.resolved":
    case "provider.approval.respond.failed":
    case "user-input.requested":
    case "user-input.resolved":
    case "provider.user-input.respond.failed":
      return true;
    default:
      return false;
  }
}

function retainProjectionMessagesAfterRevert(
  messages: ReadonlyArray<ProjectionThreadMessage>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
): ReadonlyArray<ProjectionThreadMessage> {
  const retainedMessageIds = new Set<string>();
  const retainedTurnIds = new Set<string>();
  const keptTurns = turns.filter(
    (turn) =>
      turn.turnId !== null &&
      turn.checkpointTurnCount !== null &&
      turn.checkpointTurnCount <= turnCount,
  );
  for (const turn of keptTurns) {
    if (turn.turnId !== null) {
      retainedTurnIds.add(turn.turnId);
    }
    if (turn.pendingMessageId !== null) {
      retainedMessageIds.add(turn.pendingMessageId);
    }
    if (turn.assistantMessageId !== null) {
      retainedMessageIds.add(turn.assistantMessageId);
    }
  }

  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.messageId);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
      retainedMessageIds.add(message.messageId);
    }
  }

  const retainedUserCount = messages.filter(
    (message) => message.role === "user" && retainedMessageIds.has(message.messageId),
  ).length;
  const missingUserCount = Math.max(0, turnCount - retainedUserCount);
  if (missingUserCount > 0) {
    const fallbackUserMessages = messages
      .filter(
        (message) =>
          message.role === "user" &&
          !retainedMessageIds.has(message.messageId) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.messageId.localeCompare(right.messageId),
      )
      .slice(0, missingUserCount);
    for (const message of fallbackUserMessages) {
      retainedMessageIds.add(message.messageId);
    }
  }

  const retainedAssistantCount = messages.filter(
    (message) => message.role === "assistant" && retainedMessageIds.has(message.messageId),
  ).length;
  const missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingAssistantCount > 0) {
    const fallbackAssistantMessages = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !retainedMessageIds.has(message.messageId) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.messageId.localeCompare(right.messageId),
      )
      .slice(0, missingAssistantCount);
    for (const message of fallbackAssistantMessages) {
      retainedMessageIds.add(message.messageId);
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.messageId));
}

function retainProjectionActivitiesAfterRevert(
  activities: ReadonlyArray<ProjectionThreadActivity>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
): ReadonlyArray<ProjectionThreadActivity> {
  const retainedTurnIds = new Set<string>(
    turns
      .filter(
        (turn) =>
          turn.turnId !== null &&
          turn.checkpointTurnCount !== null &&
          turn.checkpointTurnCount <= turnCount,
      )
      .flatMap((turn) => (turn.turnId === null ? [] : [turn.turnId])),
  );
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

function retainProjectionProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<ProjectionThreadProposedPlan>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
): ReadonlyArray<ProjectionThreadProposedPlan> {
  const retainedTurnIds = new Set<string>(
    turns
      .filter(
        (turn) =>
          turn.turnId !== null &&
          turn.checkpointTurnCount !== null &&
          turn.checkpointTurnCount <= turnCount,
      )
      .flatMap((turn) => (turn.turnId === null ? [] : [turn.turnId])),
  );
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

function collectThreadAttachmentRelativePaths(
  threadId: string,
  messages: ReadonlyArray<ProjectionThreadMessage>,
): Set<string> {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    return new Set();
  }
  const relativePaths = new Set<string>();
  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachment.id);
      if (!attachmentThreadSegment || attachmentThreadSegment !== threadSegment) {
        continue;
      }
      relativePaths.add(attachmentRelativePath(attachment));
    }
  }
  return relativePaths;
}

const runAttachmentSideEffects = Effect.fn("runAttachmentSideEffects")(function* (
  sideEffects: AttachmentSideEffects,
) {
  const serverConfig = yield* Effect.service(ServerConfig);
  const fileSystem = yield* Effect.service(FileSystem.FileSystem);
  const path = yield* Effect.service(Path.Path);

  const attachmentsRootDir = serverConfig.attachmentsDir;
  const readAttachmentRootEntries = fileSystem
    .readDirectory(attachmentsRootDir, { recursive: false })
    .pipe(Effect.catch(() => Effect.succeed([] as Array<string>)));

  const removeDeletedThreadAttachmentEntry = Effect.fn("removeDeletedThreadAttachmentEntry")(
    function* (
      threadSegment: string,
      ownedFileIds: ReadonlySet<string>,
      protectedFileIds: ReadonlySet<string>,
      entry: string,
    ) {
      const normalizedEntry = entry.replace(/^[/\\]+/, "").replace(/\\/g, "/");
      if (normalizedEntry.length === 0 || normalizedEntry.includes("/")) {
        return;
      }
      const attachmentId = parseAttachmentIdFromRelativePath(normalizedEntry);
      if (!attachmentId || protectedFileIds.has(attachmentId)) {
        return;
      }
      // An upload can be between its data and metadata writes. Never infer
      // generic file ownership from its lossy filename prefix alone.
      if (
        /\.(?:bin$|metadata\.|provider[.-])/u.test(normalizedEntry) &&
        !ownedFileIds.has(attachmentId)
      )
        return;
      const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachmentId);
      if (!attachmentThreadSegment || attachmentThreadSegment !== threadSegment) {
        return;
      }
      yield* fileSystem.remove(path.join(attachmentsRootDir, normalizedEntry), {
        force: true,
      });
    },
  );

  const deleteThreadAttachments = Effect.fn("deleteThreadAttachments")(function* (
    threadId: string,
  ) {
    const threadSegment = toSafeThreadAttachmentSegment(threadId);
    if (!threadSegment) {
      yield* Effect.logWarning("skipping attachment cleanup for unsafe thread id", {
        threadId,
      });
      return;
    }

    const entries = yield* readAttachmentRootEntries;
    // Thread segments are display-safe filename prefixes, not ownership
    // identities: two exact thread ids can sanitize to the same prefix. Read
    // generic upload ownership once, before deleting any metadata or sidecar.
    const protectedFileIds = new Set<string>();
    const ownedFileIds = new Set<string>();
    yield* Effect.forEach(
      entries,
      (entry) =>
        Effect.gen(function* () {
          if (!entry.endsWith(".metadata.json")) return;
          const id = parseAttachmentIdFromRelativePath(entry);
          if (!id || parseThreadSegmentFromAttachmentId(id) !== threadSegment) return;
          const owner = yield* Effect.tryPromise(() =>
            readFileAttachmentOwner(attachmentsRootDir, id),
          ).pipe(Effect.catch(() => Effect.succeed(null)));
          if (owner !== threadId) protectedFileIds.add(id);
          else ownedFileIds.add(id);
        }),
      { concurrency: 1 },
    );
    // Invalidate generic handles before the final directory inventory. Provider
    // publishers revalidate the source after publishing and compensate on
    // failure; this ordering closes the late PDF/text-sidecar publication race.
    yield* Effect.forEach(
      ownedFileIds,
      (id) =>
        fileSystem.remove(path.join(attachmentsRootDir, `${id}.metadata.json`), { force: true }),
      { concurrency: 1 },
    );
    const currentEntries = yield* readAttachmentRootEntries;
    yield* Effect.forEach(
      currentEntries,
      (entry) =>
        removeDeletedThreadAttachmentEntry(threadSegment, ownedFileIds, protectedFileIds, entry),
      {
        concurrency: 1,
      },
    );
  });

  const pruneThreadAttachmentEntry = Effect.fn("pruneThreadAttachmentEntry")(function* (
    threadSegment: string,
    keptThreadRelativePaths: Set<string>,
    keptAttachmentIds: ReadonlySet<string | null>,
    entry: string,
  ) {
    const relativePath = entry.replace(/^[/\\]+/, "").replace(/\\/g, "/");
    if (relativePath.length === 0 || relativePath.includes("/")) {
      return;
    }
    if (/\.(?:bin$|metadata\.|provider[.-])/u.test(relativePath)) return;
    const attachmentId = parseAttachmentIdFromRelativePath(relativePath);
    if (!attachmentId) {
      return;
    }
    const attachmentThreadSegment = parseThreadSegmentFromAttachmentId(attachmentId);
    if (!attachmentThreadSegment || attachmentThreadSegment !== threadSegment) {
      return;
    }

    const absolutePath = path.join(attachmentsRootDir, relativePath);
    const fileInfo = yield* fileSystem
      .stat(absolutePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!fileInfo || fileInfo.type !== "File") {
      return;
    }

    if (!keptThreadRelativePaths.has(relativePath) && !keptAttachmentIds.has(attachmentId)) {
      yield* fileSystem.remove(absolutePath, { force: true });
    }
  });

  const pruneThreadAttachments = Effect.fn("pruneThreadAttachments")(function* (
    threadId: string,
    keptThreadRelativePaths: Set<string>,
  ) {
    if (sideEffects.deletedThreadIds.has(threadId)) {
      return;
    }

    const threadSegment = toSafeThreadAttachmentSegment(threadId);
    if (!threadSegment) {
      yield* Effect.logWarning("skipping attachment prune for unsafe thread id", { threadId });
      return;
    }

    const entries = yield* readAttachmentRootEntries;
    const keptAttachmentIds = new Set(
      Array.from(keptThreadRelativePaths, parseAttachmentIdFromRelativePath),
    );
    // Generic handles can still be referenced by an unsent queue or a parked
    // composer draft, which the backend cannot inspect. Reverting transcript
    // messages must not destroy those stable snapshots. Their lifetime ends
    // with explicit thread deletion; existing image pruning stays unchanged.
    for (const entry of entries) {
      if (entry.endsWith(".metadata.json"))
        keptAttachmentIds.add(parseAttachmentIdFromRelativePath(entry));
    }
    yield* Effect.forEach(
      entries,
      (entry) =>
        pruneThreadAttachmentEntry(
          threadSegment,
          keptThreadRelativePaths,
          keptAttachmentIds,
          entry,
        ),
      { concurrency: 1 },
    );
  });

  yield* Effect.forEach(sideEffects.deletedThreadIds, deleteThreadAttachments, {
    concurrency: 1,
  });

  yield* Effect.forEach(
    sideEffects.prunedThreadRelativePaths.entries(),
    ([threadId, keptThreadRelativePaths]) =>
      pruneThreadAttachments(threadId, keptThreadRelativePaths),
    { concurrency: 1 },
  );

  yield* Effect.forEach(
    sideEffects.unreferencedRelativePaths,
    (relativePath) => {
      const targetPath = resolveAttachmentRelativePath({
        attachmentsDir: attachmentsRootDir,
        relativePath,
      });
      if (!targetPath) {
        return Effect.void;
      }
      return fileSystem.remove(targetPath, { force: true }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to remove unreferenced follow-up attachment", {
            targetPath,
            cause,
          }),
        ),
      );
    },
    { concurrency: 1 },
  );
});

const makeOrchestrationProjectionPipeline = Effect.fn("makeOrchestrationProjectionPipeline")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventStore = yield* OrchestrationEventStore;
    const projectionStateRepository = yield* ProjectionStateRepository;
    const projectionProjectRepository = yield* ProjectionProjectRepository;
    const projectionThreadRepository = yield* ProjectionThreadRepository;
    const projectionThreadMessageRepository = yield* ProjectionThreadMessageRepository;
    const projectionThreadProposedPlanRepository = yield* ProjectionThreadProposedPlanRepository;
    const projectionThreadActivityRepository = yield* ProjectionThreadActivityRepository;
    const projectionThreadSessionRepository = yield* ProjectionThreadSessionRepository;
    const projectionTurnRepository = yield* ProjectionTurnRepository;
    const projectionPendingApprovalRepository = yield* ProjectionPendingApprovalRepository;

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;

    const copyThreadContextProjectionRows = Effect.fn(
      "ProjectionPipeline.copyThreadContextProjectionRows",
    )(function* (input: {
      readonly sourceThreadId: ThreadId;
      readonly targetThreadId: ThreadId;
      readonly duplicatedAt: string;
      readonly messageCutoff?: ThreadForkMessageCutoff;
      readonly retainedMessageIds?: ReadonlyArray<MessageId>;
    }) {
      const copyPrefix = `copy:${input.targetThreadId}:`;

      // A copied transcript keeps the same historical repository boundary.
      // Without this fence, a fork/duplicate could restore the parent's old
      // project checkpoint into its current project after an association move.
      yield* sql`
        INSERT INTO thread_checkpoint_workspace_fences (
          thread_id, invalid_through_turn_count, association_sequence, changed_at
        )
        SELECT ${input.targetThreadId}, invalid_through_turn_count, association_sequence, changed_at
        FROM thread_checkpoint_workspace_fences WHERE thread_id = ${input.sourceThreadId}
        ON CONFLICT(thread_id) DO NOTHING
      `;
      yield* sql`
        INSERT INTO thread_checkpoint_retired_turns (thread_id, turn_id)
        SELECT ${input.targetThreadId}, ${copyPrefix} || turn_id
        FROM thread_checkpoint_retired_turns WHERE thread_id = ${input.sourceThreadId}
        ON CONFLICT(thread_id, turn_id) DO NOTHING
      `;
      yield* sql`
        INSERT INTO thread_checkpoint_request_epochs (thread_id, message_id, association_sequence)
        SELECT ${input.targetThreadId}, ${copyPrefix} || message_id, association_sequence
        FROM thread_checkpoint_request_epochs WHERE thread_id = ${input.sourceThreadId}
        ON CONFLICT(thread_id, message_id) DO NOTHING
      `;

      // Both projection duplicates and native provider forks copy historical
      // message/turn/plan/work-log context in bulk. Never copy live sessions,
      // pending approvals, or pending user-input accounting; native forks bind
      // their dormant target session through the following session-set event.
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        )
        SELECT
          ${copyPrefix} || message_id,
          ${input.targetThreadId},
          CASE
            WHEN turn_id IS NULL THEN NULL
            ELSE ${copyPrefix} || turn_id
          END,
          role,
          text,
          attachments_json,
          0,
          created_at,
          CASE
            WHEN is_streaming = 1 AND updated_at < ${input.duplicatedAt}
            THEN ${input.duplicatedAt}
            ELSE updated_at
          END
        FROM projection_thread_messages
        WHERE thread_id = ${input.sourceThreadId}
        ON CONFLICT (thread_id, message_id) DO NOTHING
      `;

      // Image ownership follows copied message identity; bytes are shared by
      // digest, so deleting/rewinding the source cannot revoke its fork's copy.
      yield* sql`INSERT INTO chat_message_images (thread_id, message_id, source, digest)
        SELECT ${input.targetThreadId}, ${copyPrefix} || message_id, source, digest
        FROM chat_message_images WHERE thread_id = ${input.sourceThreadId}
        ON CONFLICT(thread_id, message_id, source) DO NOTHING`;

      yield* sql`
        INSERT INTO projection_thread_proposed_plans (
          plan_id,
          thread_id,
          turn_id,
          plan_markdown,
          created_at,
          updated_at,
          implemented_at,
          implementation_thread_id
        )
        SELECT
          ${copyPrefix} || plan_id,
          ${input.targetThreadId},
          CASE
            WHEN turn_id IS NULL THEN NULL
            ELSE ${copyPrefix} || turn_id
          END,
          plan_markdown,
          created_at,
          updated_at,
          implemented_at,
          CASE
            WHEN implementation_thread_id = ${input.sourceThreadId}
            THEN ${input.targetThreadId}
            ELSE implementation_thread_id
          END
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${input.sourceThreadId}
        ON CONFLICT (plan_id) DO NOTHING
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        SELECT
          ${input.targetThreadId},
          ${copyPrefix} || turn_id,
          CASE
            WHEN pending_message_id IS NULL THEN NULL
            ELSE ${copyPrefix} || pending_message_id
          END,
          CASE
            WHEN source_proposed_plan_thread_id = ${input.sourceThreadId}
            THEN ${input.targetThreadId}
            ELSE source_proposed_plan_thread_id
          END,
          CASE
            WHEN source_proposed_plan_thread_id = ${input.sourceThreadId}
              AND source_proposed_plan_id IS NOT NULL
            THEN ${copyPrefix} || source_proposed_plan_id
            ELSE source_proposed_plan_id
          END,
          CASE
            WHEN assistant_message_id IS NULL THEN NULL
            ELSE ${copyPrefix} || assistant_message_id
          END,
          CASE
            WHEN state IN ('pending', 'running') THEN 'interrupted'
            ELSE state
          END,
          requested_at,
          CASE
            WHEN state IN ('pending', 'running') AND started_at IS NULL
            THEN requested_at
            ELSE started_at
          END,
          CASE
            WHEN state IN ('pending', 'running') AND completed_at IS NULL
            THEN ${input.duplicatedAt}
            ELSE completed_at
          END,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        FROM projection_turns
        WHERE thread_id = ${input.sourceThreadId}
          AND turn_id IS NOT NULL
        ON CONFLICT (thread_id, turn_id) DO NOTHING
      `;

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        SELECT
          ${copyPrefix} || activity_id,
          ${input.targetThreadId},
          CASE
            WHEN turn_id IS NULL THEN NULL
            ELSE ${copyPrefix} || turn_id
          END,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        FROM projection_thread_activities
        WHERE thread_id = ${input.sourceThreadId}
          AND kind NOT IN ('user-input.requested')
        ON CONFLICT (activity_id) DO NOTHING
      `;

      yield* sql`
        UPDATE projection_threads
        SET
          latest_turn_id = (
            SELECT CASE
              WHEN source.latest_turn_id IS NULL THEN NULL
              ELSE ${copyPrefix} || source.latest_turn_id
            END
            FROM projection_threads source
            WHERE source.thread_id = ${input.sourceThreadId}
          ),
          latest_user_message_at = (
            SELECT latest_user_message_at
            FROM projection_threads source
            WHERE source.thread_id = ${input.sourceThreadId}
          ),
          pending_approval_count = 0,
          pending_user_input_count = 0,
          has_actionable_proposed_plan = COALESCE((
            SELECT has_actionable_proposed_plan
            FROM projection_threads source
            WHERE source.thread_id = ${input.sourceThreadId}
          ), 0),
          updated_at = ${input.duplicatedAt}
        WHERE thread_id = ${input.targetThreadId}
      `;
      if (input.messageCutoff) {
        const cutoff = input.messageCutoff;
        // SDK-proven membership wins over timestamps and lexical item IDs.
        // JSON supplies one bounded structured SQL parameter, avoiding a bind
        // count explosion while retaining SQLite's exact string comparisons.
        yield* sql`
          DELETE FROM projection_thread_messages
          WHERE thread_id = ${input.targetThreadId}
          AND message_id NOT IN (
            SELECT ${copyPrefix} || value FROM json_each(${encodeJsonString(input.retainedMessageIds ?? [])})
          )
        `;
        yield* sql`
          DELETE FROM projection_turns WHERE thread_id = ${input.targetThreadId}
            AND ((checkpoint_turn_count IS NULL AND turn_id != ${copyPrefix + cutoff.turnId})
              OR checkpoint_turn_count > ${cutoff.retainedTurnCount})
        `;
        // Partial turns retain their displayed messages and an interrupted
        // lifecycle, but never claim the later filesystem checkpoint or plan.
        if (!cutoff.includesCompleteTurn) {
          yield* sql`
            UPDATE projection_turns SET state = 'interrupted',
              checkpoint_turn_count = NULL, checkpoint_ref = NULL,
              checkpoint_status = NULL, checkpoint_files_json = '[]',
              assistant_message_id = CASE WHEN EXISTS (
                SELECT 1 FROM projection_thread_messages
                WHERE thread_id = ${input.targetThreadId}
                  AND message_id = ${copyPrefix + cutoff.sourceMessageId} AND role = 'assistant'
              ) THEN ${copyPrefix + cutoff.sourceMessageId} ELSE NULL END,
              completed_at = (SELECT updated_at FROM projection_thread_messages
                WHERE thread_id = ${input.targetThreadId} AND message_id = ${copyPrefix + cutoff.sourceMessageId})
            WHERE thread_id = ${input.targetThreadId} AND turn_id = ${copyPrefix + cutoff.turnId}
          `;
        }
        yield* sql`UPDATE projection_turns SET state = 'interrupted'
          WHERE thread_id = ${input.targetThreadId} AND turn_id = ${copyPrefix + cutoff.turnId}`;
        yield* sql`
          DELETE FROM projection_thread_activities WHERE thread_id = ${input.targetThreadId}
            AND (kind IN ('approval.requested', 'user-input.requested') OR turn_id IS NULL OR turn_id NOT IN (SELECT turn_id FROM projection_turns
              WHERE thread_id = ${input.targetThreadId} AND checkpoint_turn_count IS NOT NULL))
        `;
        yield* sql`
          DELETE FROM projection_thread_proposed_plans WHERE thread_id = ${input.targetThreadId}
            AND (turn_id IS NULL OR turn_id NOT IN (SELECT turn_id FROM projection_turns
              WHERE thread_id = ${input.targetThreadId} AND checkpoint_turn_count IS NOT NULL))
        `;
        yield* sql`
          UPDATE projection_threads SET latest_turn_id = ${copyPrefix + cutoff.turnId},
            latest_user_message_at = (SELECT MAX(created_at) FROM projection_thread_messages
              WHERE thread_id = ${input.targetThreadId} AND role = 'user')
          WHERE thread_id = ${input.targetThreadId}
        `;
      }
      yield* copyVisualizationHistory(sql, {
        sourceThreadId: input.sourceThreadId,
        targetThreadId: input.targetThreadId,
        completeTurnsOnly: Boolean(input.messageCutoff),
      });
    });

    const applyProjectsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyProjectsProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "project.created":
          yield* projectionProjectRepository.upsert({
            projectId: event.payload.projectId,
            title: event.payload.title,
            workspaceRoot: event.payload.workspaceRoot,
            additionalWorkspaceRoots: event.payload.additionalWorkspaceRoots ?? [],
            defaultModelSelection: event.payload.defaultModelSelection,
            scripts: event.payload.scripts,
            createdAt: event.payload.createdAt,
            updatedAt: event.payload.updatedAt,
            deletedAt: null,
          });
          return;

        case "project.meta-updated": {
          const existingRow = yield* projectionProjectRepository.getById({
            projectId: event.payload.projectId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionProjectRepository.upsert({
            ...existingRow.value,
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.workspaceRoot !== undefined
              ? { workspaceRoot: event.payload.workspaceRoot }
              : {}),
            ...(event.payload.additionalWorkspaceRoots !== undefined
              ? { additionalWorkspaceRoots: event.payload.additionalWorkspaceRoots }
              : {}),
            ...(event.payload.defaultModelSelection !== undefined
              ? { defaultModelSelection: event.payload.defaultModelSelection }
              : {}),
            ...(event.payload.scripts !== undefined ? { scripts: event.payload.scripts } : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "project.deleted": {
          const existingRow = yield* projectionProjectRepository.getById({
            projectId: event.payload.projectId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionProjectRepository.upsert({
            ...existingRow.value,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          });
          return;
        }

        default:
          return;
      }
    });

    const refreshThreadShellSummary = Effect.fn("refreshThreadShellSummary")(function* (
      threadId: ThreadId,
    ) {
      const existingRow = yield* projectionThreadRepository.getById({
        threadId,
      });
      if (Option.isNone(existingRow)) {
        return;
      }

      const [
        latestUserMessageAt,
        latestPlanForTurn,
        latestPlan,
        pendingUserInputCount,
        pendingApprovalCount,
      ] = yield* Effect.all([
        projectionThreadMessageRepository.getLatestUserMessageAtByThreadId({ threadId }),
        existingRow.value.latestTurnId === null
          ? Effect.succeed(Option.none<ProjectionThreadProposedPlan>())
          : projectionThreadProposedPlanRepository.getLatestByThreadId({
              threadId,
              turnId: existingRow.value.latestTurnId,
            }),
        projectionThreadProposedPlanRepository.getLatestByThreadId({ threadId }),
        projectionThreadActivityRepository.countPendingUserInputByThreadId({ threadId }),
        projectionPendingApprovalRepository.countPendingByThreadId({ threadId }),
      ]);

      const selectedPlan = Option.isSome(latestPlanForTurn) ? latestPlanForTurn : latestPlan;
      const hasActionableProposedPlan =
        Option.isSome(selectedPlan) && selectedPlan.value.implementedAt === null;

      yield* projectionThreadRepository.upsert({
        ...existingRow.value,
        latestUserMessageAt: Option.getOrNull(latestUserMessageAt),
        pendingApprovalCount,
        pendingUserInputCount,
        hasActionableProposedPlan: hasActionableProposedPlan ? 1 : 0,
      });
    });

    /**
     * Organization/origin sidecar writes. They run inside the existing
     * `projection.threads` projector (same transaction and cursor) so no new
     * projector has to replay history at startup. Historical events carry none
     * of these fields and therefore create no rows.
     */
    const applyThreadOrganizationProjection = Effect.fn("applyThreadOrganizationProjection")(
      function* (event: OrchestrationEvent) {
        switch (event.type) {
          case "thread.created": {
            const { groupId, description, provenance, origin } = event.payload;
            if (
              groupId === undefined &&
              description === undefined &&
              provenance === undefined &&
              origin === undefined
            ) {
              return;
            }
            yield* patchThreadMetadata(
              sql,
              event.payload.threadId,
              {
                ...(groupId !== undefined ? { groupId } : {}),
                ...(description !== undefined ? { description } : {}),
                ...(provenance !== undefined ? { provenance } : {}),
                ...(origin !== undefined ? { origin } : {}),
              },
              event.payload.createdAt,
            );
            return;
          }
          case "thread.deleted":
            if (event.payload.deletionId === undefined) {
              yield* clearThreadMetadataColumn(
                sql,
                event.payload.threadId,
                "deletion_id",
                event.payload.deletedAt,
              );
              return;
            }
            yield* patchThreadMetadata(
              sql,
              event.payload.threadId,
              { deletionId: event.payload.deletionId },
              event.payload.deletedAt,
            );
            return;
          case "thread.restored":
            if (event.payload.detachFromGroup === true) {
              yield* patchThreadMetadata(
                sql,
                event.payload.threadId,
                { groupId: null, deletionId: null },
                event.payload.updatedAt,
              );
              return;
            }
            yield* clearThreadMetadataColumn(
              sql,
              event.payload.threadId,
              "deletion_id",
              event.payload.updatedAt,
            );
            return;
          case "thread.archived":
            if (event.payload.archiveCascadeId === undefined) {
              yield* clearThreadMetadataColumn(
                sql,
                event.payload.threadId,
                "archive_cascade_id",
                event.payload.updatedAt,
              );
              return;
            }
            yield* patchThreadMetadata(
              sql,
              event.payload.threadId,
              { archiveCascadeId: event.payload.archiveCascadeId },
              event.payload.updatedAt,
            );
            return;
          case "thread.unarchived":
            yield* clearThreadMetadataColumn(
              sql,
              event.payload.threadId,
              "archive_cascade_id",
              event.payload.updatedAt,
            );
            return;
          case "thread.metadata-updated":
            yield* patchThreadMetadata(
              sql,
              event.payload.threadId,
              {
                ...(event.payload.groupId !== undefined ? { groupId: event.payload.groupId } : {}),
                ...(event.payload.origin !== undefined ? { origin: event.payload.origin } : {}),
                ...(event.payload.description !== undefined
                  ? { description: event.payload.description }
                  : {}),
              },
              event.payload.updatedAt,
            );
            return;
          case "thread.group-created":
            yield* insertThreadGroup(sql, {
              id: event.payload.groupId,
              ownerThreadId: event.payload.ownerThreadId,
              title: event.payload.title,
              description: event.payload.description,
              provenance: event.payload.provenance,
              createdAt: event.payload.createdAt,
              updatedAt: event.payload.createdAt,
              deletedAt: null,
              deletionId: null,
            });
            return;
          case "thread.group-deleted":
            yield* updateThreadGroup(
              sql,
              event.payload.groupId,
              { deletedAt: event.payload.deletedAt, deletionId: event.payload.deletionId },
              event.payload.deletedAt,
            );
            return;
          case "thread.group-restored":
            yield* updateThreadGroup(
              sql,
              event.payload.groupId,
              { deletedAt: null, deletionId: null },
              event.payload.updatedAt,
            );
            return;
          case "thread.group-meta-updated":
            yield* updateThreadGroup(
              sql,
              event.payload.groupId,
              {
                ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
                ...(event.payload.description !== undefined
                  ? { description: event.payload.description }
                  : {}),
              },
              event.payload.updatedAt,
            );
            return;
          default:
            return;
        }
      },
    );

    const applyThreadsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadsProjection",
    )(function* (event, attachmentSideEffects) {
      yield* applyThreadOrganizationProjection(event).pipe(
        Effect.mapError(toPersistenceSqlError("ProjectionPipeline.threadOrganization:query")),
      );
      switch (event.type) {
        case "thread.created":
          yield* projectionThreadRepository.upsert({
            threadId: event.payload.threadId,
            projectId: event.payload.projectId,
            title: event.payload.title,
            modelSelection: event.payload.modelSelection,
            ...(event.payload.subagentLimits !== undefined
              ? { subagentLimits: event.payload.subagentLimits }
              : {}),
            ...(event.payload.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: event.payload.codexContextWindowOverride }
              : {}),
            ...(event.payload.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: event.payload.codexPostTurnPercent }
              : {}),
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: event.payload.branch,
            worktreePath: event.payload.worktreePath,
            latestTurnId: null,
            createdAt: event.payload.createdAt,
            updatedAt: event.payload.updatedAt,
            archivedAt: null,
            latestUserMessageAt: null,
            pendingApprovalCount: 0,
            pendingUserInputCount: 0,
            hasActionableProposedPlan: 0,
            deletedAt: null,
          });
          return;

        case "thread.duplicated":
          yield* copyThreadContextProjectionRows({
            sourceThreadId: event.payload.sourceThreadId,
            targetThreadId: event.payload.targetThreadId,
            duplicatedAt: event.payload.duplicatedAt,
          }).pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.copyThreadContextProjectionRows:query"),
            ),
          );
          // Visible-context copies have no native resume cursor. Preserve an
          // explicit durable bootstrap admission rather than guessing from
          // message IDs or an empty runtime (both also occur for native forks).
          yield* sql`
            INSERT INTO projection_thread_context_bootstraps (thread_id, pending)
            VALUES (${event.payload.targetThreadId}, 1)
            ON CONFLICT(thread_id) DO NOTHING
          `.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.contextBootstrap:insert")),
          );
          yield* refreshThreadShellSummary(event.payload.targetThreadId);
          return;

        case "thread.forked":
          yield* copyThreadContextProjectionRows({
            sourceThreadId: event.payload.sourceThreadId,
            targetThreadId: event.payload.targetThreadId,
            duplicatedAt: event.payload.forkedAt,
            ...(event.payload.messageCutoff ? { messageCutoff: event.payload.messageCutoff } : {}),
            ...(event.payload.retainedMessageIds
              ? { retainedMessageIds: event.payload.retainedMessageIds }
              : {}),
          }).pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.copyThreadContextProjectionRows:query"),
            ),
          );
          yield* refreshThreadShellSummary(event.payload.targetThreadId);
          return;

        case "thread.archived": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            archivedAt: event.payload.archivedAt,
            updatedAt: event.payload.updatedAt,
          });
          if (
            (yield* countThreadFollowUps(sql, event.payload.threadId).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            )) > 0
          ) {
            yield* setFollowUpQueuePaused(sql, event.payload.threadId, true, event.occurredAt).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
          }
          return;
        }

        case "thread.unarchived": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            archivedAt: null,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.meta-updated": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          if (
            event.payload.projectId !== undefined &&
            event.payload.projectId !== existingRow.value.projectId
          ) {
            // Keep old summaries for the transcript and monotonic turn count,
            // but revoke their filesystem authority atomically with the move.
            // Do not reset counts or rewrite native provider history here.
            yield* sql`
              INSERT INTO thread_checkpoint_retired_turns (thread_id, turn_id)
              SELECT ${event.payload.threadId}, turn_id FROM projection_turns
              WHERE thread_id = ${event.payload.threadId} AND turn_id IS NOT NULL
              ON CONFLICT(thread_id, turn_id) DO NOTHING
            `.pipe(
              Effect.mapError(
                toPersistenceSqlError("ProjectionPipeline.checkpointRetiredTurns:query"),
              ),
            );
            yield* sql`
              INSERT INTO thread_checkpoint_workspace_fences (
                thread_id, invalid_through_turn_count, association_sequence, changed_at
              )
              SELECT ${event.payload.threadId}, COALESCE(MAX(checkpoint_turn_count), 0),
                ${event.sequence}, ${event.payload.updatedAt}
              FROM projection_turns WHERE thread_id = ${event.payload.threadId}
              ON CONFLICT(thread_id) DO UPDATE SET
                invalid_through_turn_count = MAX(invalid_through_turn_count, excluded.invalid_through_turn_count),
                association_sequence = excluded.association_sequence,
                changed_at = excluded.changed_at
            `.pipe(
              Effect.mapError(
                toPersistenceSqlError("ProjectionPipeline.checkpointWorkspaceFence:query"),
              ),
            );
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(event.payload.projectId !== undefined
              ? { projectId: event.payload.projectId }
              : {}),
            ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
            ...(event.payload.modelSelection !== undefined
              ? { modelSelection: event.payload.modelSelection }
              : {}),
            ...(event.payload.subagentLimits !== undefined
              ? { subagentLimits: event.payload.subagentLimits }
              : {}),
            ...(event.payload.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: event.payload.codexContextWindowOverride }
              : {}),
            ...(event.payload.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: event.payload.codexPostTurnPercent }
              : {}),
            ...(event.payload.branch !== undefined ? { branch: event.payload.branch } : {}),
            ...(event.payload.worktreePath !== undefined
              ? { worktreePath: event.payload.worktreePath }
              : {}),
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.runtime-mode-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            runtimeMode: DEFAULT_RUNTIME_MODE,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.interaction-mode-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.turn-start-requested": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            ...(event.payload.modelSelection !== undefined &&
            event.payload.scheduledFollowUp === undefined
              ? { modelSelection: event.payload.modelSelection }
              : {}),
            ...(event.payload.subagentLimits !== undefined
              ? { subagentLimits: event.payload.subagentLimits }
              : {}),
            ...(event.payload.codexContextWindowOverride !== undefined
              ? { codexContextWindowOverride: event.payload.codexContextWindowOverride }
              : {}),
            ...(event.payload.codexPostTurnPercent !== undefined
              ? { codexPostTurnPercent: event.payload.codexPostTurnPercent }
              : {}),
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            updatedAt: maxIso(existingRow.value.updatedAt, event.payload.createdAt),
          });
          return;
        }

        case "thread.deleted": {
          attachmentSideEffects.deletedThreadIds.add(event.payload.threadId);
          yield* clearThreadFollowUps(sql, event.payload.threadId).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          yield* deleteThreadFollowUpState(sql, event.payload.threadId).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            deletedAt: event.payload.deletedAt,
            updatedAt: event.payload.deletedAt,
          });
          return;
        }

        case "thread.restored": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            deletedAt: null,
            updatedAt: event.payload.updatedAt,
          });
          return;
        }

        case "thread.message-sent": {
          if (isStreamingAssistantMessageEvent(event)) {
            return;
          }
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            updatedAt: maxIso(existingRow.value.updatedAt, event.occurredAt),
          });
          if (event.payload.role === "user") {
            yield* refreshThreadShellSummary(event.payload.threadId);
          }
          return;
        }

        case "thread.message.assistant-repair-applied": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            updatedAt: maxIso(existingRow.value.updatedAt, event.occurredAt),
          });
          return;
        }

        case "thread.proposed-plan-upserted":
        case "thread.approval-response-requested":
        case "thread.user-input-response-requested": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            updatedAt: maxIso(existingRow.value.updatedAt, event.occurredAt),
          });
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.activity-appended": {
          if (!doesActivityAffectThreadShellSummary(event)) {
            return;
          }
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            updatedAt: maxIso(existingRow.value.updatedAt, event.occurredAt),
          });
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.session-set": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const activeTurnId = event.payload.session.activeTurnId;
          const candidateActiveTurn =
            activeTurnId === null
              ? Option.none<ProjectionTurnById>()
              : yield* projectionTurnRepository.getByTurnId({
                  threadId: event.payload.threadId,
                  turnId: activeTurnId,
                });
          const currentLatestTurn =
            existingRow.value.latestTurnId === null
              ? Option.none<ProjectionTurnById>()
              : yield* projectionTurnRepository.getByTurnId({
                  threadId: event.payload.threadId,
                  turnId: existingRow.value.latestTurnId,
                });
          const latestTurnId =
            event.payload.codexFailedRoot?.turnId ??
            (activeTurnId !== null &&
            shouldPromoteLatestTurnFromSessionSet({
              currentLatestTurn,
              candidateActiveTurn,
              candidateActiveTurnId: activeTurnId,
              sessionUpdatedAt: event.payload.session.updatedAt,
            })
              ? activeTurnId
              : existingRow.value.latestTurnId);
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId,
            updatedAt: maxIso(existingRow.value.updatedAt, event.occurredAt),
          });
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.turn-diff-completed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          if (event.payload.status === "missing") {
            // Provider diff notifications create checkpoint metadata, but the
            // absence of a captured git ref is not evidence that a turn ended.
            // Keep shell lifecycle selection on the provider-owned turn.
            return;
          }
          const currentLatestTurn =
            existingRow.value.latestTurnId === null
              ? Option.none<ProjectionTurnById>()
              : yield* projectionTurnRepository.getByTurnId({
                  threadId: event.payload.threadId,
                  turnId: existingRow.value.latestTurnId,
                });
          const candidateTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          const latestTurnId = shouldPromoteLatestTurn({
            currentLatestTurn,
            candidateTurn,
            candidateTurnId: event.payload.turnId,
            candidateObservedAt: event.payload.completedAt,
          })
            ? event.payload.turnId
            : existingRow.value.latestTurnId;
          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId,
            updatedAt: maxIso(existingRow.value.updatedAt, event.occurredAt),
          });
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.reverted": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }

          const retainedTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          let latestTurnId: ProjectionTurn["turnId"] = null;
          let latestCheckpointTurnCount = -1;
          for (let index = 0; index < retainedTurns.length; index += 1) {
            const turn = retainedTurns[index];
            if (
              !turn ||
              turn.turnId === null ||
              turn.checkpointTurnCount === null ||
              turn.checkpointTurnCount > event.payload.turnCount
            ) {
              continue;
            }
            if (turn.checkpointTurnCount > latestCheckpointTurnCount) {
              latestCheckpointTurnCount = turn.checkpointTurnCount;
              latestTurnId = turn.turnId;
            }
          }

          yield* projectionThreadRepository.upsert({
            ...existingRow.value,
            latestTurnId,
            updatedAt: event.occurredAt,
          });
          if (
            (yield* countThreadFollowUps(sql, event.payload.threadId).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            )) > 0
          ) {
            yield* setFollowUpQueuePaused(sql, event.payload.threadId, true, event.occurredAt).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
          }
          yield* refreshThreadShellSummary(event.payload.threadId);
          return;
        }

        case "thread.turn-interrupt-requested": {
          if (event.payload.preserveFollowUpQueue !== true) {
            if (
              (yield* countThreadFollowUps(sql, event.payload.threadId).pipe(
                Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
              )) > 0
            ) {
              yield* setFollowUpQueuePaused(
                sql,
                event.payload.threadId,
                true,
                event.occurredAt,
              ).pipe(
                Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
              );
            }
          }
          return;
        }

        case "thread.session-stop-requested": {
          if (
            (yield* countThreadFollowUps(sql, event.payload.threadId).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            )) > 0
          ) {
            yield* setFollowUpQueuePaused(sql, event.payload.threadId, true, event.occurredAt).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
          }
          return;
        }

        case "thread.follow-up-enqueued": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* upsertFollowUpItem(sql, event.payload.threadId, event.payload.item).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          if (event.payload.pauseQueue === true || event.payload.resumeQueue === true) {
            yield* setFollowUpQueuePaused(
              sql,
              event.payload.threadId,
              event.payload.pauseQueue === true,
              event.occurredAt,
            ).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
          }
          return;
        }

        case "thread.follow-up-updated": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const previousItem = yield* readFollowUpItem(
            sql,
            event.payload.threadId,
            event.payload.item.id,
          ).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          yield* upsertFollowUpItem(sql, event.payload.threadId, event.payload.item, {
            ...(event.payload.prioritize !== undefined
              ? { prioritize: event.payload.prioritize }
              : {}),
          }).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          if (event.payload.resumeQueue === true) {
            yield* setFollowUpQueuePaused(
              sql,
              event.payload.threadId,
              false,
              event.occurredAt,
            ).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
          }
          if (previousItem && previousItem.attachments.length > 0) {
            const retainedIds = new Set(
              event.payload.item.attachments.map((attachment) => attachment.id),
            );
            const removedAttachments = previousItem.attachments.filter(
              (attachment) => !retainedIds.has(attachment.id),
            );
            const pruned = yield* pruneUnreferencedFollowUpAttachments(
              sql,
              event.payload.threadId,
              removedAttachments,
            ).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
            for (const relPath of pruned) {
              attachmentSideEffects.unreferencedRelativePaths.add(relPath);
            }
          }
          return;
        }

        case "thread.follow-up-removed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const previousItem = yield* readFollowUpItem(
            sql,
            event.payload.threadId,
            event.payload.itemId,
          ).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          yield* deleteFollowUpItem(sql, event.payload.threadId, event.payload.itemId).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          if (
            (yield* countThreadFollowUps(sql, event.payload.threadId).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            )) === 0
          ) {
            yield* setFollowUpQueuePaused(
              sql,
              event.payload.threadId,
              false,
              event.payload.removedAt,
            ).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
          }
          if (previousItem && previousItem.attachments.length > 0) {
            const pruned = yield* pruneUnreferencedFollowUpAttachments(
              sql,
              event.payload.threadId,
              previousItem.attachments,
            ).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
            for (const relPath of pruned) {
              attachmentSideEffects.unreferencedRelativePaths.add(relPath);
            }
          }
          return;
        }

        case "thread.follow-up-cleared": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          const previousState = yield* readThreadFollowUpState(sql, event.payload.threadId);
          yield* clearThreadFollowUps(sql, event.payload.threadId).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          yield* setFollowUpQueuePaused(
            sql,
            event.payload.threadId,
            false,
            event.payload.clearedAt,
          ).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          const candidateAttachments = previousState.items.flatMap((item) => item.attachments);
          if (candidateAttachments.length > 0) {
            const pruned = yield* pruneUnreferencedFollowUpAttachments(
              sql,
              event.payload.threadId,
              candidateAttachments,
            ).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
            for (const relPath of pruned) {
              attachmentSideEffects.unreferencedRelativePaths.add(relPath);
            }
          }
          return;
        }

        case "thread.follow-up-dispatched": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* deleteFollowUpItem(sql, event.payload.threadId, event.payload.itemId).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          if (
            (yield* countThreadFollowUps(sql, event.payload.threadId).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            )) === 0
          ) {
            yield* setFollowUpQueuePaused(
              sql,
              event.payload.threadId,
              false,
              event.payload.dispatchedAt,
            ).pipe(
              Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
            );
          }
          return;
        }

        case "thread.follow-up-blocked": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* setFollowUpItemBlocked(sql, event.payload).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          return;
        }

        case "thread.follow-up-resumed": {
          const existingRow = yield* projectionThreadRepository.getById({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingRow)) {
            return;
          }
          yield* clearBlockedStatesForFollowUps(sql, event.payload).pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.applyThreadsProjection")),
          );
          return;
        }

        default:
          return;
      }
    });

    const closeStreamingMessagesForTerminalTurn = Effect.fn(
      "ProjectionPipeline.closeStreamingMessagesForTerminalTurn",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly updatedAt: string;
    }) {
      // Codex and other providers can terminate a turn through interruption,
      // error, or checkpoint completion without emitting a non-streaming
      // replacement for every partial assistant message. Closing all streaming
      // assistant rows for the terminal turn keeps renderer "working" state
      // bound to provider truth instead of stale per-message flags.
      yield* projectionThreadMessageRepository.closeStreamingByTurnId(input);
    });

    const applyThreadMessagesProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadMessagesProjection",
    )(function* (event, attachmentSideEffects) {
      switch (event.type) {
        case "thread.message-sent": {
          const eventTurn =
            event.payload.turnId === null
              ? Option.none<ProjectionTurnById>()
              : yield* projectionTurnRepository.getByTurnId({
                  threadId: event.payload.threadId,
                  turnId: event.payload.turnId,
                });
          const terminalTurnCompletedAt = completedAtForTerminalTurn(
            Option.getOrUndefined(eventTurn),
          );
          if (
            event.payload.streaming &&
            terminalTurnCompletedAt === null &&
            event.payload.attachments === undefined &&
            projectionThreadMessageRepository.appendStreamingDelta !== undefined
          ) {
            yield* projectionThreadMessageRepository.appendStreamingDelta({
              messageId: event.payload.messageId,
              threadId: event.payload.threadId,
              turnId: event.payload.turnId,
              role: event.payload.role,
              deltaText: event.payload.text,
              createdAt: event.payload.createdAt,
              updatedAt: event.payload.updatedAt,
            });
            return;
          }
          const existingMessage = yield* projectionThreadMessageRepository.getByThreadAndMessageId({
            threadId: event.payload.threadId,
            messageId: event.payload.messageId,
          });
          const previousMessage = Option.getOrUndefined(existingMessage);
          const streamingReplayForTerminalTurn =
            event.payload.streaming && terminalTurnCompletedAt !== null;
          const shouldKeepCompletedMessageText =
            streamingReplayForTerminalTurn &&
            previousMessage !== undefined &&
            !previousMessage.isStreaming &&
            previousMessage.text.length > 0;
          const canonicalCreatedAt =
            terminalTurnCompletedAt !== null &&
            (previousMessage?.createdAt ?? event.payload.createdAt) > terminalTurnCompletedAt
              ? terminalTurnCompletedAt
              : (previousMessage?.createdAt ?? event.payload.createdAt);
          const nextText = Option.match(existingMessage, {
            onNone: () => event.payload.text,
            onSome: (message) => {
              if (shouldKeepCompletedMessageText) {
                return message.text;
              }
              if (event.payload.streaming) {
                return `${message.text}${event.payload.text}`;
              }
              if (event.payload.text.length === 0) {
                return message.text;
              }
              return event.payload.text;
            },
          });
          const nextAttachments =
            event.payload.attachments !== undefined
              ? yield* materializeAttachmentsForProjection({
                  attachments: event.payload.attachments,
                })
              : previousMessage?.attachments;
          yield* projectionThreadMessageRepository.upsert({
            messageId: event.payload.messageId,
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            role: event.payload.role,
            text: nextText,
            ...(nextAttachments !== undefined ? { attachments: [...nextAttachments] } : {}),
            // App-server replay/backfill can deliver old streaming deltas after
            // Cafe has already projected the provider turn as terminal. Preserve
            // snapshot-only text when useful, but never let those reconciliation
            // events reopen renderer streaming/work indicators for a completed
            // turn; the CLI's terminal lifecycle is authoritative here.
            isStreaming: event.payload.streaming && terminalTurnCompletedAt === null,
            // A replayed provider delta can be observed after Stop/restart even
            // though it still belongs to the already-terminal turn. Clamp both
            // message timestamps to the canonical terminal boundary: `updatedAt`
            // doubles as the renderer's completed-at value, so advancing it with
            // transport replay time makes a stopped response appear to keep
            // working. The text may still repair an otherwise-empty snapshot.
            createdAt: canonicalCreatedAt,
            updatedAt:
              terminalTurnCompletedAt === null
                ? maxIso(previousMessage?.updatedAt ?? null, event.payload.updatedAt)
                : terminalTurnCompletedAt,
          });
          return;
        }

        case "thread.message.assistant-repair-applied": {
          const existingMessage = yield* projectionThreadMessageRepository.getByThreadAndMessageId({
            threadId: event.payload.threadId,
            messageId: event.payload.messageId,
          });
          if (Option.isNone(existingMessage) || existingMessage.value.role !== "assistant") {
            return;
          }

          yield* projectionThreadMessageRepository.upsert({
            ...existingMessage.value,
            text: `${existingMessage.value.text}${event.payload.suffix}`,
            isStreaming: false,
            turnId: event.payload.turnId,
            updatedAt: maxIso(existingMessage.value.updatedAt, event.payload.repairedAt),
          });
          return;
        }

        case "thread.turn-interrupt-requested": {
          const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          const terminalTurnId =
            event.payload.turnId ??
            (Option.isSome(existingSession) ? existingSession.value.activeTurnId : null);
          if (terminalTurnId === null || terminalTurnId === undefined) {
            return;
          }
          yield* closeStreamingMessagesForTerminalTurn({
            threadId: event.payload.threadId,
            turnId: terminalTurnId,
            updatedAt: event.payload.createdAt,
          });
          return;
        }

        case "thread.turn-diff-completed": {
          if (event.payload.status === "missing") {
            return;
          }
          yield* closeStreamingMessagesForTerminalTurn({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            updatedAt: event.payload.completedAt,
          });
          return;
        }

        case "thread.session-set": {
          if (event.payload.codexFailedRoot !== undefined) {
            yield* closeStreamingMessagesForTerminalTurn({
              threadId: event.payload.threadId,
              turnId: event.payload.codexFailedRoot.turnId,
              updatedAt: event.payload.codexFailedRoot.completedAt,
            });
            return;
          }
          if (
            event.payload.session.activeTurnId !== null ||
            (event.payload.session.status !== "ready" &&
              event.payload.session.status !== "error" &&
              event.payload.session.status !== "interrupted" &&
              event.payload.session.status !== "stopped")
          ) {
            return;
          }
          const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
            threadId: event.payload.threadId,
          });
          if (Option.isNone(existingSession) || existingSession.value.activeTurnId === null) {
            return;
          }
          yield* closeStreamingMessagesForTerminalTurn({
            threadId: event.payload.threadId,
            turnId: existingSession.value.activeTurnId,
            updatedAt: event.payload.session.updatedAt,
          });
          return;
        }

        case "thread.reverted": {
          const existingRows = yield* projectionThreadMessageRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptRows = retainProjectionMessagesAfterRevert(
            existingRows,
            existingTurns,
            event.payload.turnCount,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }

          yield* projectionThreadMessageRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadMessageRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          const followUpState = yield* readThreadFollowUpState(sql, event.payload.threadId);
          const keptPaths = collectThreadAttachmentRelativePaths(event.payload.threadId, keptRows);
          for (const relPath of collectFollowUpAttachmentRelativePaths(followUpState.items)) {
            keptPaths.add(relPath);
          }
          attachmentSideEffects.prunedThreadRelativePaths.set(event.payload.threadId, keptPaths);
          return;
        }

        default:
          return;
      }
    });

    const applyThreadProposedPlansProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadProposedPlansProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "thread.proposed-plan-upserted":
          yield* projectionThreadProposedPlanRepository.upsert({
            planId: event.payload.proposedPlan.id,
            threadId: event.payload.threadId,
            turnId: event.payload.proposedPlan.turnId,
            planMarkdown: event.payload.proposedPlan.planMarkdown,
            implementedAt: event.payload.proposedPlan.implementedAt,
            implementationThreadId: event.payload.proposedPlan.implementationThreadId,
            createdAt: event.payload.proposedPlan.createdAt,
            updatedAt: event.payload.proposedPlan.updatedAt,
          });
          return;

        case "thread.reverted": {
          const existingRows = yield* projectionThreadProposedPlanRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }

          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptRows = retainProjectionProposedPlansAfterRevert(
            existingRows,
            existingTurns,
            event.payload.turnCount,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }

          yield* projectionThreadProposedPlanRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadProposedPlanRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          return;
        }

        default:
          return;
      }
    });

    const applyThreadActivitiesProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadActivitiesProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "thread.activity-appended":
          yield* projectionThreadActivityRepository.upsert({
            activityId: event.payload.activity.id,
            threadId: event.payload.threadId,
            turnId: event.payload.activity.turnId,
            tone: event.payload.activity.tone,
            kind: event.payload.activity.kind,
            summary: event.payload.activity.summary,
            payload: event.payload.activity.payload,
            // The append ledger is the only order shared by live delivery,
            // replay and reconnect snapshots. Provider-local counters may
            // reset on resume; millisecond timestamps and UUID ordering can
            // put an old terminal descriptor after a child's explicit restart.
            sequence: event.sequence,
            createdAt: event.payload.activity.createdAt,
          });

          // Only the internal accepted-send fact consumes a copy whose native
          // completion raced ahead of its ACK. This command is not exposed by
          // the client command schema; arbitrary diagnostic prose and provider
          // activity payloads do not supply this authority. Replay uses the
          // same exact chat/turn fact without resurrecting terminal execution.
          if (
            event.payload.activity.kind === "provider.context.bootstrap.accepted" &&
            event.payload.activity.turnId !== null &&
            event.payload.activity.payload !== null &&
            typeof event.payload.activity.payload === "object" &&
            !Array.isArray(event.payload.activity.payload) &&
            "version" in event.payload.activity.payload &&
            event.payload.activity.payload.version === 1 &&
            Object.keys(event.payload.activity.payload).length === 1
          ) {
            yield* sql`
              UPDATE projection_thread_context_bootstraps SET pending = 0
              WHERE thread_id = ${event.payload.threadId} AND pending = 1
            `.pipe(
              Effect.mapError(
                toPersistenceSqlError("ProjectionPipeline.contextBootstrap:accepted"),
              ),
            );
          }

          // This fact describes settings captured before submission; its
          // asynchronous persistence is not provider execution. In particular
          // a delayed metadata write cannot extend an already completed turn's
          // generation duration or its terminal recovery watermark.
          if (
            event.payload.activity.turnId !== null &&
            event.payload.activity.kind !== "provider.turn.configuration" &&
            event.payload.activity.kind !== "provider.context.bootstrap.accepted" &&
            // A delayed root diagnostic is not additional execution. Recovery
            // bookkeeping likewise belongs to a new continuation, never to
            // the already-failed root's frozen clock. Keep genuine late tool
            // work's existing duration semantics; exclude only these exact
            // server-authored operational markers and terminal diagnostics.
            event.payload.activity.kind !== "runtime.error" &&
            !(
              event.commandId?.startsWith("server:") &&
              event.payload.activity.kind === "runtime.warning" &&
              event.payload.activity.payload !== null &&
              typeof event.payload.activity.payload === "object" &&
              "recovery" in event.payload.activity.payload &&
              typeof event.payload.activity.payload.recovery === "string" &&
              [
                "codex-transient-preparation",
                "codex-transient-recovery-waiting",
                "codex-transient-continuation-attempted",
                "codex-transient-continuation-resubmit-attempted",
                "codex-transient-continuation-unsubmitted",
                "codex-transient-continuation-accepted",
                "codex-transient-recovery-cancelled",
                "codex-transient-recovery-uncertain",
              ].includes(event.payload.activity.payload.recovery)
            )
          ) {
            const existingTurn = yield* projectionTurnRepository.getByTurnId({
              threadId: event.payload.threadId,
              turnId: event.payload.activity.turnId,
            });
            if (Option.isSome(existingTurn) && isTerminalTurnState(existingTurn.value.state)) {
              // Children retain their own received activity timestamps. Their
              // parent turnId groups history; it is not proof that a failed
              // root resumed inference. Keep completed-root late-work handling
              // unchanged, and reserve this exception for schema-valid child
              // lifecycle events beneath an already failed root.
              const payload = event.payload.activity.payload;
              if (
                existingTurn.value.state === "error" &&
                (event.commandId?.startsWith("server:") ||
                  event.commandId?.startsWith("provider:codex:")) &&
                event.payload.activity.kind === "runtime.warning" &&
                isCodexNativeRetryWarningPayload(payload)
              ) {
                // Native retry observations can belong to an independently
                // running child. Grouping them under the parent is not proof
                // that its failed root resumed or changed its terminal time.
                return;
              }
              if (
                existingTurn.value.state === "error" &&
                ["task.started", "task.progress", "task.completed"].includes(
                  event.payload.activity.kind,
                ) &&
                payload !== null &&
                typeof payload === "object" &&
                "subagent" in payload &&
                isRuntimeSubagentPresentation(payload.subagent)
              ) {
                return;
              }
              yield* projectionTurnRepository.upsertByTurnId(
                extendCompletedTurnAt(existingTurn.value, event.payload.activity.createdAt),
              );
            }
          }
          return;

        case "thread.reverted": {
          const existingRows = yield* projectionThreadActivityRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          if (existingRows.length === 0) {
            return;
          }
          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptRows = retainProjectionActivitiesAfterRevert(
            existingRows,
            existingTurns,
            event.payload.turnCount,
          );
          if (keptRows.length === existingRows.length) {
            return;
          }
          yield* projectionThreadActivityRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(keptRows, projectionThreadActivityRepository.upsert, {
            concurrency: 1,
          }).pipe(Effect.asVoid);
          // Revert temporarily replaces every activity, including retained
          // rows. Prune only after reinsertion so their private copies survive.
          yield* sql`DELETE FROM provider_activity_diagnostics
            WHERE thread_id = ${event.payload.threadId} AND NOT EXISTS (
              SELECT 1 FROM projection_thread_activities AS retained
              WHERE retained.activity_id = provider_activity_diagnostics.activity_id
                AND retained.thread_id = provider_activity_diagnostics.thread_id
                AND retained.turn_id IS provider_activity_diagnostics.turn_id
            )`.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.pruneRevertedDiagnostics")),
          );
          return;
        }

        default:
          return;
      }
    });

    const applyThreadGoalsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadGoalsProjection",
    )(function* (event, _attachmentSideEffects) {
      if (event.type !== "thread.goal-synced") {
        return;
      }
      const goal = event.payload.goal;
      if (goal === null) {
        yield* sql`
          DELETE FROM projection_thread_goals
          WHERE thread_id = ${event.payload.threadId}
        `.pipe(
          Effect.catchTag("SqlError", (sqlError) =>
            Effect.fail(
              toPersistenceSqlError("ProjectionPipeline.applyThreadGoalsProjection:delete")(
                sqlError,
              ),
            ),
          ),
        );
        return;
      }

      // The decider cryptographically binds the canonical goal to the Cafe
      // aggregate id before this projector runs. Persist only that canonical
      // identity; provider-native thread ids never enter projection storage.
      yield* sql`
        INSERT INTO projection_thread_goals (
          thread_id,
          objective,
          status,
          token_budget,
          tokens_used,
          time_used_seconds,
          created_at,
          updated_at
        )
        VALUES (
          ${event.payload.threadId},
          ${goal.objective},
          ${goal.status},
          ${goal.tokenBudget},
          ${goal.tokensUsed},
          ${goal.timeUsedSeconds},
          ${goal.createdAt},
          ${goal.updatedAt}
        )
        ON CONFLICT (thread_id)
        DO UPDATE SET
          objective = excluded.objective,
          status = excluded.status,
          token_budget = excluded.token_budget,
          tokens_used = excluded.tokens_used,
          time_used_seconds = excluded.time_used_seconds,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.catchTag("SqlError", (sqlError) =>
          Effect.fail(
            toPersistenceSqlError("ProjectionPipeline.applyThreadGoalsProjection:upsert")(sqlError),
          ),
        ),
      );
    });

    const applyThreadSessionsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadSessionsProjection",
    )(function* (event, _attachmentSideEffects) {
      if (event.type === "thread.turn-start-requested") {
        if (event.payload.runtimeRecovery?.codexTransientFailure !== undefined) {
          // This admitted intent is a backed-off continuation of an exact
          // failed root in a still-live context, not evidence that native work
          // started. Retain the error/ready timestamp used by its final CAS and
          // keep surviving children visible until a concrete native start.
          // Ordinary starts and verified owner-loss recovery are unchanged.
          return;
        }
        const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
          threadId: event.payload.threadId,
        });
        yield* projectionThreadSessionRepository.upsert({
          threadId: event.payload.threadId,
          status: "starting",
          providerName: Option.isSome(existingSession) ? existingSession.value.providerName : null,
          providerInstanceId: Option.isSome(existingSession)
            ? existingSession.value.providerInstanceId
            : null,
          runtimeMode: Option.isSome(existingSession)
            ? existingSession.value.runtimeMode
            : event.payload.runtimeMode,
          ...(Option.isSome(existingSession) &&
          existingSession.value.subagentRuntimeId !== undefined
            ? { subagentRuntimeId: existingSession.value.subagentRuntimeId }
            : {}),
          ...(Option.isSome(existingSession) &&
          existingSession.value.maxConcurrentSubagents !== undefined
            ? { maxConcurrentSubagents: existingSession.value.maxConcurrentSubagents }
            : {}),
          ...(Option.isSome(existingSession) &&
          existingSession.value.codexContextWindowOverride !== undefined
            ? { codexContextWindowOverride: existingSession.value.codexContextWindowOverride }
            : {}),
          ...(Option.isSome(existingSession) &&
          existingSession.value.codexAutoCompactTokenLimit !== undefined
            ? { codexAutoCompactTokenLimit: existingSession.value.codexAutoCompactTokenLimit }
            : {}),
          activeTurnId: null,
          lastError: null,
          updatedAt: Option.isSome(existingSession)
            ? maxIso(existingSession.value.updatedAt, event.payload.createdAt)
            : event.payload.createdAt,
        });
        return;
      }
      if (event.type === "thread.turn-interrupt-requested") {
        const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
          threadId: event.payload.threadId,
        });
        if (Option.isNone(existingSession)) {
          return;
        }
        const interruptedTurnId = event.payload.turnId ?? existingSession.value.activeTurnId;
        if (interruptedTurnId === null || interruptedTurnId === undefined) {
          return;
        }
        if (
          existingSession.value.activeTurnId === null &&
          existingSession.value.status !== "starting" &&
          existingSession.value.status !== "running"
        ) {
          return;
        }
        if (
          existingSession.value.activeTurnId !== null &&
          existingSession.value.activeTurnId !== interruptedTurnId
        ) {
          return;
        }
        yield* projectionThreadSessionRepository.upsert({
          threadId: event.payload.threadId,
          status: "interrupted",
          providerName: existingSession.value.providerName,
          providerInstanceId: existingSession.value.providerInstanceId,
          runtimeMode: existingSession.value.runtimeMode,
          ...materializedSubagentLimitFields(existingSession.value),
          activeTurnId: null,
          lastError: existingSession.value.lastError,
          updatedAt: maxIso(existingSession.value.updatedAt, event.payload.createdAt),
        });
        return;
      }
      if (event.type === "thread.turn-diff-completed") {
        if (event.payload.status === "missing") {
          return;
        }
        const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
          threadId: event.payload.threadId,
        });
        if (
          Option.isNone(existingSession) ||
          existingSession.value.activeTurnId !== event.payload.turnId
        ) {
          return;
        }
        const status = terminalSessionStatusForCheckpointStatus(event.payload.status);
        yield* projectionThreadSessionRepository.upsert({
          threadId: event.payload.threadId,
          status,
          providerName: existingSession.value.providerName,
          providerInstanceId: existingSession.value.providerInstanceId,
          runtimeMode: existingSession.value.runtimeMode,
          ...materializedSubagentLimitFields(existingSession.value),
          activeTurnId: null,
          lastError: status === "ready" ? null : existingSession.value.lastError,
          updatedAt: maxIso(existingSession.value.updatedAt, event.payload.completedAt),
        });
        return;
      }
      if (event.type !== "thread.session-set") {
        return;
      }
      const existingSession = yield* projectionThreadSessionRepository.getByThreadId({
        threadId: event.payload.threadId,
      });
      if (
        Option.isSome(existingSession) &&
        isStaleProvisionalSessionReplay({
          current: existingSession.value,
          incoming: event.payload.session,
        })
      ) {
        // Provider-daemon replay is at-least-once and can finish an old
        // multi-command runtime event after startup reconciliation has already
        // advanced the session. Preserve append-only audit history, but do not
        // resurrect provisional startup intent that has no provider turn.
        return;
      }
      const runningActiveTurn =
        event.payload.session.status === "running" && event.payload.session.activeTurnId !== null
          ? yield* projectionTurnRepository.getByTurnId({
              threadId: event.payload.threadId,
              turnId: event.payload.session.activeTurnId,
            })
          : Option.none<ProjectionTurnById>();
      const permitsTerminalTurnRecovery =
        event.payload.terminalTurnRecovery === "live-provider-continuation";
      if (
        !permitsTerminalTurnRecovery &&
        Option.isSome(runningActiveTurn) &&
        isTerminalTurnState(runningActiveTurn.value.state)
      ) {
        const status = terminalSessionStatusForTurnState(runningActiveTurn.value.state);
        yield* projectionThreadSessionRepository.upsert({
          threadId: event.payload.threadId,
          status,
          providerName: event.payload.session.providerName,
          providerInstanceId: event.payload.session.providerInstanceId ?? null,
          runtimeMode: event.payload.session.runtimeMode,
          ...materializedSubagentLimitFields(
            event.payload.session,
            Option.getOrUndefined(existingSession),
          ),
          activeTurnId: null,
          lastError: status === "ready" ? null : event.payload.session.lastError,
          updatedAt: maxIso(
            Option.isSome(existingSession)
              ? existingSession.value.updatedAt
              : event.payload.session.updatedAt,
            runningActiveTurn.value.completedAt !== null
              ? maxIso(event.payload.session.updatedAt, runningActiveTurn.value.completedAt)
              : event.payload.session.updatedAt,
          ),
        });
        return;
      }
      if (
        event.payload.session.activeTurnId === null &&
        (event.payload.session.status === "ready" ||
          event.payload.session.status === "error" ||
          event.payload.session.status === "interrupted" ||
          event.payload.session.status === "stopped") &&
        Option.isSome(existingSession) &&
        existingSession.value.activeTurnId !== null
      ) {
        const turnId = existingSession.value.activeTurnId;
        const existingTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: event.payload.threadId,
          turnId,
        });
        const nextState =
          event.payload.session.status === "error"
            ? "error"
            : event.payload.session.status === "ready"
              ? "completed"
              : "interrupted";
        if (Option.isSome(existingTurn)) {
          yield* projectionTurnRepository.upsertByTurnId({
            ...existingTurn.value,
            state:
              existingTurn.value.state === "error" || existingTurn.value.state === "interrupted"
                ? existingTurn.value.state
                : nextState,
            completedAt: existingTurn.value.completedAt ?? event.payload.session.updatedAt,
            startedAt: existingTurn.value.startedAt ?? event.payload.session.updatedAt,
            requestedAt: existingTurn.value.requestedAt ?? event.payload.session.updatedAt,
          });
        } else {
          yield* projectionTurnRepository.upsertByTurnId({
            threadId: event.payload.threadId,
            turnId,
            pendingMessageId: null,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            assistantMessageId: null,
            state: nextState,
            requestedAt: event.payload.session.updatedAt,
            startedAt: event.payload.session.updatedAt,
            completedAt: event.payload.session.updatedAt,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
          });
        }
      }

      if (
        event.payload.session.status === "running" &&
        event.payload.session.activeTurnId !== null
      ) {
        const existingRow = yield* projectionThreadRepository.getById({
          threadId: event.payload.threadId,
        });
        const activeTurn = runningActiveTurn;
        const latestTurn =
          Option.isSome(existingRow) && existingRow.value.latestTurnId !== null
            ? yield* projectionTurnRepository.getByTurnId({
                threadId: event.payload.threadId,
                turnId: existingRow.value.latestTurnId,
              })
            : Option.none<ProjectionTurnById>();
        if (
          !permitsTerminalTurnRecovery &&
          Option.isSome(latestTurn) &&
          latestTurn.value.turnId !== event.payload.session.activeTurnId &&
          !shouldPromoteLatestTurnFromSessionSet({
            currentLatestTurn: latestTurn,
            candidateActiveTurn: activeTurn,
            candidateActiveTurnId: event.payload.session.activeTurnId,
            sessionUpdatedAt: event.payload.session.updatedAt,
          }) &&
          isTerminalTurnState(latestTurn.value.state)
        ) {
          const status = terminalSessionStatusForTurnState(latestTurn.value.state);
          yield* projectionThreadSessionRepository.upsert({
            threadId: event.payload.threadId,
            status,
            providerName: event.payload.session.providerName,
            providerInstanceId: event.payload.session.providerInstanceId ?? null,
            runtimeMode: event.payload.session.runtimeMode,
            ...materializedSubagentLimitFields(
              event.payload.session,
              Option.getOrUndefined(existingSession),
            ),
            activeTurnId: null,
            lastError: status === "ready" ? null : event.payload.session.lastError,
            updatedAt: maxIso(
              Option.isSome(existingSession)
                ? existingSession.value.updatedAt
                : event.payload.session.updatedAt,
              latestTurn.value.completedAt !== null
                ? maxIso(event.payload.session.updatedAt, latestTurn.value.completedAt)
                : event.payload.session.updatedAt,
            ),
          });
          return;
        }
      }

      if (
        event.payload.session.status === "running" &&
        event.payload.session.activeTurnId !== null &&
        Option.isSome(existingSession) &&
        existingSession.value.activeTurnId !== null &&
        existingSession.value.activeTurnId !== event.payload.session.activeTurnId
      ) {
        const previousActiveTurn = yield* projectionTurnRepository.getByTurnId({
          threadId: event.payload.threadId,
          turnId: existingSession.value.activeTurnId,
        });
        const shouldRetirePreviousActiveTurn =
          Option.isSome(previousActiveTurn) &&
          previousActiveTurn.value.state === "running" &&
          shouldPromoteLatestTurnFromSessionSet({
            currentLatestTurn: previousActiveTurn,
            candidateActiveTurn: runningActiveTurn,
            candidateActiveTurnId: event.payload.session.activeTurnId,
            sessionUpdatedAt: event.payload.session.updatedAt,
          });

        if (shouldRetirePreviousActiveTurn) {
          // A later concrete provider-owned turn is durable evidence that the
          // prior active turn id was only provisional or stale. Close it here so
          // renderer gates, interrupt targeting, and streaming markers follow
          // the same single-active-turn invariant as the Codex CLI/TUI.
          yield* projectionTurnRepository.upsertByTurnId({
            ...previousActiveTurn.value,
            state: "interrupted",
            completedAt: previousActiveTurn.value.completedAt ?? event.payload.session.updatedAt,
            startedAt: previousActiveTurn.value.startedAt ?? event.payload.session.updatedAt,
            requestedAt: previousActiveTurn.value.requestedAt ?? event.payload.session.updatedAt,
          });
          yield* projectionThreadMessageRepository.closeStreamingByTurnId({
            threadId: event.payload.threadId,
            turnId: existingSession.value.activeTurnId,
            updatedAt: event.payload.session.updatedAt,
          });
        }
      }

      yield* projectionThreadSessionRepository.upsert({
        threadId: event.payload.threadId,
        status: event.payload.session.status,
        providerName: event.payload.session.providerName,
        providerInstanceId: event.payload.session.providerInstanceId ?? null,
        runtimeMode: event.payload.session.runtimeMode,
        ...materializedSubagentLimitFields(
          event.payload.session,
          Option.getOrUndefined(existingSession),
        ),
        activeTurnId: event.payload.session.activeTurnId,
        lastError: event.payload.session.lastError,
        updatedAt: Option.isSome(existingSession)
          ? maxIso(existingSession.value.updatedAt, event.payload.session.updatedAt)
          : event.payload.session.updatedAt,
      });
    });

    const applyThreadTurnsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyThreadTurnsProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "thread.turn-start-requested": {
          // Bind a real Cafe user request to its current association before
          // provider I/O. Native history/replay alone must not mint destination
          // filesystem authority for previously unseen historical turns.
          yield* sql`
            INSERT INTO thread_checkpoint_request_epochs (thread_id, message_id, association_sequence)
            SELECT ${event.payload.threadId}, ${event.payload.messageId}, association_sequence
            FROM thread_checkpoint_workspace_fences WHERE thread_id = ${event.payload.threadId}
            ON CONFLICT(thread_id, message_id) DO NOTHING
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.checkpointRequestEpoch:query"),
            ),
          );
          yield* projectionTurnRepository.replacePendingTurnStart({
            threadId: event.payload.threadId,
            messageId: event.payload.messageId,
            sourceProposedPlanThreadId: event.payload.sourceProposedPlan?.threadId ?? null,
            sourceProposedPlanId: event.payload.sourceProposedPlan?.planId ?? null,
            requestedAt: event.payload.createdAt,
          });
          return;
        }

        case "thread.turn-steer-requested": {
          // Bind a real Cafe steer request to its current association before
          // provider I/O. If this steer is promoted to a next turn, destination
          // checkpoint eligibility remains scoped to this association epoch.
          yield* sql`
            INSERT INTO thread_checkpoint_request_epochs (thread_id, message_id, association_sequence)
            SELECT ${event.payload.threadId}, ${event.payload.messageId}, association_sequence
            FROM thread_checkpoint_workspace_fences WHERE thread_id = ${event.payload.threadId}
            ON CONFLICT(thread_id, message_id) DO NOTHING
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.checkpointRequestEpoch:query"),
            ),
          );
          return;
        }

        case "thread.session-set": {
          const failedRoot = event.payload.codexFailedRoot;
          if (failedRoot !== undefined) {
            // Serialized engine admission already bound this exact ACK to the
            // saved request. Create a failed row directly: no observed start
            // exists, and neither acceptance nor context readiness is running.
            const existing = yield* projectionTurnRepository.getByTurnId({
              threadId: event.payload.threadId,
              turnId: failedRoot.turnId,
            });
            yield* projectionTurnRepository.upsertByTurnId({
              threadId: event.payload.threadId,
              turnId: failedRoot.turnId,
              pendingMessageId: failedRoot.messageId,
              sourceProposedPlanThreadId: null,
              sourceProposedPlanId: null,
              assistantMessageId: Option.isSome(existing)
                ? existing.value.assistantMessageId
                : null,
              state: "error",
              requestedAt: failedRoot.requestedAt,
              startedAt: Option.isSome(existing) ? existing.value.startedAt : null,
              completedAt: Option.isSome(existing)
                ? (existing.value.completedAt ?? failedRoot.completedAt)
                : failedRoot.completedAt,
              checkpointTurnCount: Option.isSome(existing)
                ? existing.value.checkpointTurnCount
                : null,
              checkpointRef: Option.isSome(existing) ? existing.value.checkpointRef : null,
              checkpointStatus: Option.isSome(existing) ? existing.value.checkpointStatus : null,
              checkpointFiles: Option.isSome(existing) ? existing.value.checkpointFiles : [],
            });
            yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
              threadId: event.payload.threadId,
            });
            return;
          }
          const turnId = event.payload.session.activeTurnId;
          if (
            turnId === null &&
            (event.payload.session.status === "ready" ||
              event.payload.session.status === "error" ||
              event.payload.session.status === "interrupted" ||
              event.payload.session.status === "stopped")
          ) {
            const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
              threadId: event.payload.threadId,
            });
            if (
              Option.isSome(pendingTurnStart) &&
              event.payload.session.updatedAt >= pendingTurnStart.value.requestedAt
            ) {
              yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
                threadId: event.payload.threadId,
              });
            }
            return;
          }
          if (turnId === null || event.payload.session.status !== "running") {
            return;
          }

          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId,
          });
          const permitsTerminalTurnRecovery =
            event.payload.terminalTurnRecovery === "live-provider-continuation";
          if (
            !permitsTerminalTurnRecovery &&
            Option.isSome(existingTurn) &&
            isTerminalTurnState(existingTurn.value.state)
          ) {
            // Codex app-server can replay old `running` session snapshots after
            // a checkpoint has already made the same turn terminal, especially
            // during daemon replay/backfill. A provider-owned running turn must
            // use a fresh turn id; never let an old session snapshot reopen a
            // completed/interrupted/error turn or it will corrupt steering and
            // "still running" UI gates.
            return;
          }
          const pendingTurnStart = yield* projectionTurnRepository.getPendingTurnStartByThreadId({
            threadId: event.payload.threadId,
          });
          // A real native turn consumes the copy. Session materialization
          // alone may retire the provisional pending row, so that row is not
          // evidence of delivery. Idle start, failed start and restart never
          // enter this branch; terminal native turn replays were rejected above.
          yield* sql`
            UPDATE projection_thread_context_bootstraps SET pending = 0
            WHERE thread_id = ${event.payload.threadId} AND pending = 1
          `.pipe(
            Effect.mapError(toPersistenceSqlError("ProjectionPipeline.contextBootstrap:consume")),
          );
          const turnStartedAt = event.payload.session.updatedAt;
          const resolvedPendingMessageId =
            event.payload.pendingMessageId ??
            (Option.isSome(pendingTurnStart) ? pendingTurnStart.value.messageId : null);
          if (Option.isSome(existingTurn)) {
            const nextState =
              !permitsTerminalTurnRecovery &&
              (existingTurn.value.state === "error" || existingTurn.value.state === "interrupted")
                ? existingTurn.value.state
                : "running";
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              state: nextState,
              completedAt: nextState === "running" ? null : existingTurn.value.completedAt,
              pendingMessageId: existingTurn.value.pendingMessageId ?? resolvedPendingMessageId,
              sourceProposedPlanThreadId:
                existingTurn.value.sourceProposedPlanThreadId ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.sourceProposedPlanThreadId
                  : null),
              sourceProposedPlanId:
                existingTurn.value.sourceProposedPlanId ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.sourceProposedPlanId
                  : null),
              startedAt: existingTurn.value.startedAt ?? turnStartedAt,
              requestedAt:
                existingTurn.value.requestedAt ??
                (Option.isSome(pendingTurnStart)
                  ? pendingTurnStart.value.requestedAt
                  : turnStartedAt),
            });
          } else {
            yield* projectionTurnRepository.upsertByTurnId({
              turnId,
              threadId: event.payload.threadId,
              pendingMessageId: resolvedPendingMessageId,
              sourceProposedPlanThreadId: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.sourceProposedPlanThreadId
                : null,
              sourceProposedPlanId: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.sourceProposedPlanId
                : null,
              assistantMessageId: null,
              state: "running",
              requestedAt: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.requestedAt
                : turnStartedAt,
              startedAt: turnStartedAt,
              completedAt: null,
              checkpointTurnCount: null,
              checkpointRef: null,
              checkpointStatus: null,
              checkpointFiles: [],
            });
          }

          yield* projectionTurnRepository.deletePendingTurnStartByThreadId({
            threadId: event.payload.threadId,
          });
          return;
        }

        case "thread.message-sent": {
          if (event.payload.turnId === null || event.payload.role !== "assistant") {
            return;
          }
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (Option.isSome(existingTurn)) {
            const nextState =
              existingTurn.value.state === "error" ||
              existingTurn.value.state === "interrupted" ||
              existingTurn.value.state === "completed"
                ? existingTurn.value.state
                : "running";
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              assistantMessageId: event.payload.messageId,
              state: nextState,
              completedAt: isTerminalTurnState(nextState)
                ? (existingTurn.value.completedAt ?? event.payload.updatedAt)
                : existingTurn.value.completedAt,
              startedAt: existingTurn.value.startedAt ?? event.payload.createdAt,
              requestedAt: existingTurn.value.requestedAt ?? event.payload.createdAt,
            });
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            assistantMessageId: event.payload.messageId,
            state: "running",
            requestedAt: event.payload.createdAt,
            startedAt: event.payload.createdAt,
            completedAt: null,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
          });
          return;
        }

        case "thread.turn-interrupt-requested": {
          if (event.payload.turnId === undefined) {
            return;
          }
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (Option.isSome(existingTurn)) {
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              state: "interrupted",
              completedAt: existingTurn.value.completedAt ?? event.payload.createdAt,
              startedAt: existingTurn.value.startedAt ?? event.payload.createdAt,
              requestedAt: existingTurn.value.requestedAt ?? event.payload.createdAt,
            });
            return;
          }
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            assistantMessageId: null,
            state: "interrupted",
            requestedAt: event.payload.createdAt,
            startedAt: event.payload.createdAt,
            completedAt: event.payload.createdAt,
            checkpointTurnCount: null,
            checkpointRef: null,
            checkpointStatus: null,
            checkpointFiles: [],
          });
          return;
        }

        case "thread.turn-diff-completed": {
          const existingTurn = yield* projectionTurnRepository.getByTurnId({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
          if (
            Option.isSome(existingTurn) &&
            existingTurn.value.checkpointStatus !== null &&
            existingTurn.value.checkpointStatus !== "missing" &&
            event.payload.status === "missing"
          ) {
            return;
          }
          const nextState = event.payload.status === "error" ? "error" : "completed";
          yield* projectionTurnRepository.clearCheckpointTurnConflict({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
            checkpointTurnCount: event.payload.checkpointTurnCount,
          });

          if (Option.isSome(existingTurn)) {
            const preservesTurnLifecycle = event.payload.status === "missing";
            const completedAt = preservesTurnLifecycle
              ? existingTurn.value.completedAt
              : maxIso(existingTurn.value.completedAt, event.payload.completedAt);
            yield* projectionTurnRepository.upsertByTurnId({
              ...existingTurn.value,
              assistantMessageId: preservesTurnLifecycle
                ? (existingTurn.value.assistantMessageId ?? event.payload.assistantMessageId)
                : event.payload.assistantMessageId,
              state: preservesTurnLifecycle ? existingTurn.value.state : nextState,
              checkpointTurnCount: event.payload.checkpointTurnCount,
              checkpointRef: event.payload.checkpointRef,
              checkpointStatus: event.payload.status,
              checkpointFiles: event.payload.files,
              checkpointCompletedAt: event.payload.completedAt,
              startedAt: preservesTurnLifecycle
                ? existingTurn.value.startedAt
                : (existingTurn.value.startedAt ?? event.payload.completedAt),
              requestedAt: preservesTurnLifecycle
                ? existingTurn.value.requestedAt
                : (existingTurn.value.requestedAt ?? event.payload.completedAt),
              completedAt,
            });
            return;
          }
          const isMissingProviderDiff = event.payload.status === "missing";
          yield* projectionTurnRepository.upsertByTurnId({
            turnId: event.payload.turnId,
            threadId: event.payload.threadId,
            pendingMessageId: null,
            sourceProposedPlanThreadId: null,
            sourceProposedPlanId: null,
            assistantMessageId: event.payload.assistantMessageId,
            // This orphan row exists only to retain checkpoint metadata until
            // the authoritative turn lifecycle arrives. Do not manufacture a
            // terminal turn from a diff-only notification.
            state: isMissingProviderDiff ? "running" : nextState,
            requestedAt: event.payload.completedAt,
            startedAt: event.payload.completedAt,
            completedAt: isMissingProviderDiff ? null : event.payload.completedAt,
            checkpointTurnCount: event.payload.checkpointTurnCount,
            checkpointRef: event.payload.checkpointRef,
            checkpointStatus: event.payload.status,
            checkpointFiles: event.payload.files,
            checkpointCompletedAt: event.payload.completedAt,
          });
          return;
        }

        case "thread.reverted": {
          const existingTurns = yield* projectionTurnRepository.listByThreadId({
            threadId: event.payload.threadId,
          });
          const keptTurns = existingTurns.filter(
            (turn) =>
              turn.turnId !== null &&
              turn.checkpointTurnCount !== null &&
              turn.checkpointTurnCount <= event.payload.turnCount,
          );
          yield* projectionTurnRepository.deleteByThreadId({
            threadId: event.payload.threadId,
          });
          yield* Effect.forEach(
            keptTurns,
            (turn) =>
              turn.turnId === null
                ? Effect.void
                : projectionTurnRepository.upsertByTurnId({
                    ...turn,
                    turnId: turn.turnId,
                  }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          yield* reconcileVisualizationHistory(sql, event.payload.threadId).pipe(
            Effect.mapError(
              toPersistenceSqlError("ProjectionPipeline.visualizationHistory:reconcile"),
            ),
          );
          return;
        }

        default:
          return;
      }
    });

    const applyCheckpointsProjection: ProjectorDefinition["apply"] = () => Effect.void;

    const applyPendingApprovalsProjection: ProjectorDefinition["apply"] = Effect.fn(
      "applyPendingApprovalsProjection",
    )(function* (event, _attachmentSideEffects) {
      switch (event.type) {
        case "thread.activity-appended": {
          const requestId =
            extractActivityRequestId(event.payload.activity.payload) ??
            event.metadata.requestId ??
            null;
          if (requestId === null) {
            return;
          }
          const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
            requestId,
          });
          if (event.payload.activity.kind === "approval.resolved") {
            const resolvedDecisionRaw =
              typeof event.payload.activity.payload === "object" &&
              event.payload.activity.payload !== null &&
              "decision" in event.payload.activity.payload
                ? (event.payload.activity.payload as { decision?: unknown }).decision
                : null;
            const resolvedDecision =
              resolvedDecisionRaw === "accept" ||
              resolvedDecisionRaw === "acceptForSession" ||
              resolvedDecisionRaw === "decline" ||
              resolvedDecisionRaw === "cancel"
                ? resolvedDecisionRaw
                : null;
            yield* projectionPendingApprovalRepository.upsert({
              requestId,
              threadId: Option.isSome(existingRow)
                ? existingRow.value.threadId
                : event.payload.threadId,
              turnId: Option.isSome(existingRow)
                ? existingRow.value.turnId
                : event.payload.activity.turnId,
              status: "resolved",
              decision: resolvedDecision,
              createdAt: Option.isSome(existingRow)
                ? existingRow.value.createdAt
                : event.payload.activity.createdAt,
              resolvedAt: event.payload.activity.createdAt,
            });
            return;
          }
          if (event.payload.activity.kind === "provider.approval.respond.failed") {
            const payload =
              typeof event.payload.activity.payload === "object" &&
              event.payload.activity.payload !== null
                ? (event.payload.activity.payload as Record<string, unknown>)
                : null;
            const detail =
              typeof payload?.detail === "string" ? payload.detail.toLowerCase() : null;
            if (isStalePendingApprovalFailureDetail(detail)) {
              if (Option.isNone(existingRow)) {
                return;
              }
              if (existingRow.value.status === "resolved") {
                return;
              }
              yield* projectionPendingApprovalRepository.upsert({
                requestId,
                threadId: existingRow.value.threadId,
                turnId: existingRow.value.turnId,
                status: "resolved",
                decision: null,
                createdAt: existingRow.value.createdAt,
                resolvedAt: event.payload.activity.createdAt,
              });
              return;
            }
            return;
          }
          // Only approval-requested activities should create pending-approval
          // rows.  Other activity kinds that happen to carry a requestId
          // (e.g. user-input.requested / user-input.resolved) must not
          // pollute this projection; they have their own targeted shell
          // summary accounting.
          if (event.payload.activity.kind !== "approval.requested") {
            return;
          }
          if (Option.isSome(existingRow) && existingRow.value.status === "resolved") {
            return;
          }
          yield* projectionPendingApprovalRepository.upsert({
            requestId,
            threadId: event.payload.threadId,
            turnId: event.payload.activity.turnId,
            status: "pending",
            decision: null,
            createdAt: Option.isSome(existingRow)
              ? existingRow.value.createdAt
              : event.payload.activity.createdAt,
            resolvedAt: null,
          });
          return;
        }

        case "thread.approval-response-requested": {
          const existingRow = yield* projectionPendingApprovalRepository.getByRequestId({
            requestId: event.payload.requestId,
          });
          yield* projectionPendingApprovalRepository.upsert({
            requestId: event.payload.requestId,
            threadId: Option.isSome(existingRow)
              ? existingRow.value.threadId
              : event.payload.threadId,
            turnId: Option.isSome(existingRow) ? existingRow.value.turnId : null,
            status: "resolved",
            decision: event.payload.decision,
            createdAt: Option.isSome(existingRow)
              ? existingRow.value.createdAt
              : event.payload.createdAt,
            resolvedAt: event.payload.createdAt,
          });
          return;
        }

        default:
          return;
      }
    });

    const projectors: ReadonlyArray<ProjectorDefinition> = [
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.projects,
        apply: applyProjectsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
        apply: applyThreadMessagesProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
        apply: applyThreadProposedPlansProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
        apply: applyThreadActivitiesProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
        apply: applyThreadSessionsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadGoals,
        apply: applyThreadGoalsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threadTurns,
        apply: applyThreadTurnsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
        apply: applyCheckpointsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.pendingApprovals,
        apply: applyPendingApprovalsProjection,
      },
      {
        name: ORCHESTRATION_PROJECTOR_NAMES.threads,
        apply: applyThreadsProjection,
      },
    ];

    const runProjectorForEvent = Effect.fn("runProjectorForEvent")(function* (
      projector: ProjectorDefinition,
      event: OrchestrationEvent,
    ) {
      const attachmentSideEffects: AttachmentSideEffects = {
        deletedThreadIds: new Set<string>(),
        prunedThreadRelativePaths: new Map<string, Set<string>>(),
        unreferencedRelativePaths: new Set<string>(),
      };

      yield* sql.withTransaction(
        projector.apply(event, attachmentSideEffects).pipe(
          Effect.flatMap(() =>
            projectionStateRepository.upsert({
              projector: projector.name,
              lastAppliedSequence: event.sequence,
              updatedAt: event.occurredAt,
            }),
          ),
        ),
      );

      yield* runAttachmentSideEffects(attachmentSideEffects).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("failed to apply projected attachment side-effects", {
            projector: projector.name,
            sequence: event.sequence,
            eventType: event.type,
            cause,
          }),
        ),
      );
    });

    const bootstrapProjector = (projector: ProjectorDefinition) =>
      projectionStateRepository
        .getByProjector({
          projector: projector.name,
        })
        .pipe(
          Effect.flatMap((stateRow) =>
            Stream.runForEach(
              eventStore.readFromSequence(
                Option.isSome(stateRow) ? stateRow.value.lastAppliedSequence : 0,
              ),
              (event) => runProjectorForEvent(projector, event),
            ),
          ),
        );

    const projectEvent: OrchestrationProjectionPipelineShape["projectEvent"] = (event) =>
      Effect.gen(function* () {
        const attachmentSideEffects: AttachmentSideEffects = {
          deletedThreadIds: new Set<string>(),
          prunedThreadRelativePaths: new Map<string, Set<string>>(),
          unreferencedRelativePaths: new Set<string>(),
        };

        yield* sql.withTransaction(
          Effect.forEach(projectors, (projector) => projector.apply(event, attachmentSideEffects), {
            concurrency: 1,
            discard: true,
          }).pipe(
            Effect.flatMap(() => {
              const stateRows = projectors.map((projector) => ({
                projector: projector.name,
                lastAppliedSequence: event.sequence,
                updatedAt: event.occurredAt,
              }));
              return projectionStateRepository.upsertMany
                ? projectionStateRepository.upsertMany(stateRows)
                : Effect.forEach(stateRows, projectionStateRepository.upsert, {
                    concurrency: 1,
                    discard: true,
                  });
            }),
          ),
        );

        if (
          attachmentSideEffects.deletedThreadIds.size > 0 ||
          attachmentSideEffects.prunedThreadRelativePaths.size > 0 ||
          attachmentSideEffects.unreferencedRelativePaths.size > 0
        ) {
          yield* runAttachmentSideEffects(attachmentSideEffects).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("failed to apply projected attachment side-effects", {
                sequence: event.sequence,
                eventType: event.type,
                cause,
              }),
            ),
          );
        }
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ServerConfig, serverConfig),
        Effect.asVoid,
        Effect.catchTag("SqlError", (sqlError) =>
          Effect.fail(toPersistenceSqlError("ProjectionPipeline.projectEvent:query")(sqlError)),
        ),
      );

    const bootstrap: OrchestrationProjectionPipelineShape["bootstrap"] = Effect.forEach(
      projectors,
      bootstrapProjector,
      { concurrency: 1 },
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig, serverConfig),
      Effect.asVoid,
      Effect.tap(() =>
        Effect.logDebug("orchestration projection pipeline bootstrapped").pipe(
          Effect.annotateLogs({ projectors: projectors.length }),
        ),
      ),
      Effect.catchTag("SqlError", (sqlError) =>
        Effect.fail(toPersistenceSqlError("ProjectionPipeline.bootstrap:query")(sqlError)),
      ),
    );

    return {
      bootstrap,
      projectEvent,
    } satisfies OrchestrationProjectionPipelineShape;
  },
);

export const OrchestrationProjectionPipelineLive = Layer.effect(
  OrchestrationProjectionPipeline,
  makeOrchestrationProjectionPipeline(),
).pipe(
  Layer.provideMerge(ProjectionProjectRepositoryLive),
  Layer.provideMerge(ProjectionThreadRepositoryLive),
  Layer.provideMerge(ProjectionThreadMessageRepositoryLive),
  Layer.provideMerge(ProjectionThreadProposedPlanRepositoryLive),
  Layer.provideMerge(ProjectionThreadActivityRepositoryLive),
  Layer.provideMerge(ProjectionThreadSessionRepositoryLive),
  Layer.provideMerge(ProjectionTurnRepositoryLive),
  Layer.provideMerge(ProjectionPendingApprovalRepositoryLive),
  Layer.provideMerge(ProjectionStateRepositoryLive),
);
