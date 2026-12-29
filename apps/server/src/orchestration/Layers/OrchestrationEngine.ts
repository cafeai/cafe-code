import type { OrchestrationEvent, OrchestrationReadModel, ProjectId } from "@cafecode/contracts";
import { containsCafeSecrets, mapCafeSecretAnswerTexts } from "@cafecode/shared/cafeSecrets";
import {
  behaviorDenialId,
  MessageId,
  OrchestrationCommand,
  OrchestrationThreadActivity,
  ThreadId,
  ThreadTurnStartRequestedPayload,
} from "@cafecode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  linkAstreaEvent,
  astreaRetryBody,
  checkAstreaCopy,
  prepareAstreaEvent,
  resolveAstreaEvent,
  resolveAstreaQueue,
} from "../../provider/astreaEvents.ts";
import { readAstreaAttachment } from "../../provider/astreaMedia.ts";

import {
  metricAttributes,
  orchestrationCommandAckDuration,
  orchestrationCommandsTotal,
  orchestrationCommandDuration,
} from "../../observability/Metrics.ts";
import { haveSameAttachmentContent } from "../../attachmentContentCommitment.ts";
import { BehaviorPlugins } from "../../behaviorPlugins/BehaviorPlugins.ts";
import {
  type PromptAdmission,
  promptAdmissionDenial,
  promptOperations,
  withPromptAdmissionTransaction,
} from "../../behaviorPlugins/admission.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { withWriteTransaction } from "../../persistence/sqliteTransaction.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  type OrchestrationDispatchError,
  type OrchestrationProjectorDecodeError,
  OrchestrationThreadHardDeleteError,
} from "../Errors.ts";
import { decideOrchestrationCommand, readThreadGroupDeletion } from "../decider.ts";
import {
  codexTransientAcceptanceCommandId,
  makeRuntimeRecoveryBarrierReader,
} from "../providerRuntimeRecovery.ts";
import {
  markScheduledFollowUpAdmitted,
  verifyScheduledFollowUpAdmission,
} from "../../scheduledFollowups/authorization.ts";
import {
  hydrateLegacyMessageIdentitiesForThread,
  readLatestMessageIdentity,
  type PersistedMessageIdentity,
} from "../messageIdentityLedger.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import { SESSION_LIFECYCLE_SUPERSEDED } from "../sessionLifecycle.ts";
import { matchesThreadDeletion, purgeHardDeletedThreadPersistence } from "../threadHardDelete.ts";
import { isThreadBusyForFollowUpDispatch } from "../../persistence/threadFollowUpQueue.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { readThreadForkSourceVersion } from "../threadForkSourceVersion.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
  type ThreadHardDeleteFence,
} from "../Services/OrchestrationEngine.ts";
const verifyFollowUpQueueDispatchAdmission = (
  command: Extract<OrchestrationCommand, { readonly type: "thread.follow-up.dispatch" }>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Acquire the SQLite writer lock before reading authoritative state so a
    // second writer or connection cannot accept interactive work between this
    // check and event publication.
    yield* sql`UPDATE orchestration_runtime_recovery_control_state
      SET singleton = singleton WHERE singleton = 1`;

    const [latestControl] = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM orchestration_runtime_recovery_controls
        INDEXED BY idx_runtime_recovery_controls_thread_sequence
      WHERE thread_id = ${command.threadId}
      ORDER BY sequence DESC LIMIT 1
    `;
    if ((latestControl?.sequence ?? 0) !== command.expectedControlSequence) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Queued follow-up dispatch was superseded by a newer thread control.",
      });
    }

    const [eligibleThread] = yield* sql<{ readonly threadId: string }>`
      SELECT t.thread_id AS "threadId"
      FROM projection_threads t
      LEFT JOIN projection_thread_follow_up_state s ON s.thread_id = t.thread_id
      WHERE t.thread_id = ${command.threadId}
        AND t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM hard_deleted_threads h WHERE h.thread_id = t.thread_id)
        AND COALESCE(s.paused, 0) = 0
    `;
    if (!eligibleThread) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Follow-up queue cannot dispatch on an inactive or paused chat.",
      });
    }

    const [head] = yield* sql<{
      readonly itemId: string;
      readonly revision: number;
      readonly blockedCode: string | null;
    }>`
      SELECT
        item_id AS "itemId",
        revision,
        blocked_code AS "blockedCode"
      FROM projection_thread_follow_ups
      WHERE thread_id = ${command.threadId}
      ORDER BY sort_order ASC, queued_at ASC, item_id ASC
      LIMIT 1
    `;
    if (
      !head ||
      head.itemId !== command.itemId ||
      head.revision !== command.expectedRevision ||
      head.blockedCode !== null
    ) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Queued follow-up head item changed before dispatch.",
      });
    }

    if (yield* isThreadBusyForFollowUpDispatch(sql, command.threadId)) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Queued follow-up is waiting for an idle chat.",
      });
    }

    return true;
  });

const isOrchestrationCommandPreviouslyRejectedError = Schema.is(
  OrchestrationCommandPreviouslyRejectedError,
);
const isOrchestrationCommandInvariantError = Schema.is(OrchestrationCommandInvariantError);

interface CommandEnvelope {
  readonly kind: "command";
  command: OrchestrationCommand;
  result: Deferred.Deferred<{ sequence: number }, OrchestrationDispatchError>;
  startedAtMs: number;
}

type UserTurnMessageCommand =
  | Extract<OrchestrationCommand, { readonly type: "thread.turn.start" }>
  | Extract<OrchestrationCommand, { readonly type: "thread.turn.steer" }>;

interface PersistedSequenceRow {
  readonly sequence: number;
}

const decodeQuestionActivity = Schema.decodeUnknownOption(OrchestrationThreadActivity);
// The normalized 16-question/32-option maximum fits even with JSON escaping.
const MAX_QUESTION_ACTIVITY_BYTES = 1_048_576;

/** The command cache starts empty and its live activity tail is bounded. */
function readPersistedQuestionActivity(
  sql: SqlClient.SqlClient,
  command: { readonly threadId: ThreadId; readonly activityId: string },
) {
  return Effect.gen(function* () {
    if (!/^codex-async-questions:[a-f0-9]{64}$/u.test(command.activityId)) return Option.none();
    const [row] = yield* sql<{
      readonly id: string;
      readonly turnId: string | null;
      readonly tone: string;
      readonly kind: string;
      readonly summary: string;
      readonly payloadJson: string;
      readonly sequence: number | null;
      readonly createdAt: string;
    }>`
      SELECT activity_id AS id, turn_id AS "turnId", tone, kind, summary,
        payload_json AS "payloadJson", sequence, created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE activity_id = ${command.activityId} AND thread_id = ${command.threadId}
        AND kind = 'provider.async-questions'
        AND length(CAST(payload_json AS BLOB)) <= ${MAX_QUESTION_ACTIVITY_BYTES}
      LIMIT 1
    `;
    if (!row) return Option.none();
    const payload = parseRecordJson(row.payloadJson);
    if (!payload) return Option.none();
    // Decode without attaching private question content to an error/diagnostic.
    return decodeQuestionActivity({
      id: row.id,
      turnId: row.turnId,
      tone: row.tone,
      kind: row.kind,
      summary: row.summary,
      payload,
      ...(row.sequence !== null ? { sequence: row.sequence } : {}),
      createdAt: row.createdAt,
    });
  });
}

/** Recheck only the exact native questionnaire's durable lifecycle after
 * taking the writer. An ordinary response failure is not a resolution and
 * must not replace its original request. A canonical terminal record retires
 * it even when the command cache still contains an earlier pending card. */
function readPersistedUserInputActivity(
  sql: SqlClient.SqlClient,
  command: Extract<OrchestrationCommand, { readonly type: "thread.mcp-user-input.respond" }>,
) {
  return Effect.gen(function* () {
    const [row] = yield* sql<{
      readonly id: string;
      readonly turnId: string | null;
      readonly tone: string;
      readonly kind: string;
      readonly summary: string;
      readonly payloadJson: string | null;
      readonly sequence: number | null;
      readonly createdAt: string;
    }>`
      SELECT activity_id AS id, turn_id AS "turnId", tone, kind, summary,
        CASE WHEN length(CAST(payload_json AS BLOB)) <= ${MAX_QUESTION_ACTIVITY_BYTES}
          THEN payload_json ELSE NULL END AS "payloadJson",
        sequence, created_at AS "createdAt"
      FROM projection_thread_activities
        INDEXED BY idx_projection_thread_activities_thread_kind_created_id
      WHERE thread_id = ${command.threadId}
        AND kind IN ('user-input.requested', 'user-input.resolved')
        AND CASE WHEN json_valid(payload_json) THEN
          json_type(payload_json, '$.requestId') = 'text'
          AND json_extract(payload_json, '$.requestId') = ${command.requestId}
        ELSE 0 END
      ORDER BY CASE WHEN sequence IS NULL THEN 0 ELSE 1 END DESC,
        sequence DESC, created_at DESC,
        CASE WHEN kind = 'user-input.resolved' THEN 2 ELSE 1 END DESC,
        activity_id DESC
      LIMIT 1
    `;
    if (!row || row.payloadJson === null) return Option.none();
    const payload = parseRecordJson(row.payloadJson);
    if (!payload) return Option.none();
    return decodeQuestionActivity({
      id: row.id,
      turnId: row.turnId,
      tone: row.tone,
      kind: row.kind,
      summary: row.summary,
      payload,
      ...(row.sequence !== null ? { sequence: row.sequence } : {}),
      createdAt: row.createdAt,
    });
  });
}

function isUserTurnMessageCommand(
  command: OrchestrationCommand,
): command is UserTurnMessageCommand {
  return command.type === "thread.turn.start" || command.type === "thread.turn.steer";
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function parseRecordJson(value: string): Readonly<Record<string, unknown>> | null {
  try {
    return readRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

interface RetryAttachmentIdentity {
  readonly type: "image" | "file";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

function readRetryAttachmentIdentity(value: unknown): RetryAttachmentIdentity | null {
  const record = readRecord(value);
  if (
    (record?.type !== "image" && record?.type !== "file") ||
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    typeof record.mimeType !== "string" ||
    typeof record.sizeBytes !== "number"
  ) {
    return null;
  }
  return {
    type: record.type,
    id: record.id,
    name: record.name,
    mimeType: record.mimeType.toLowerCase(),
    sizeBytes: record.sizeBytes,
  };
}

/**
 * Bind stable message fields and pair the old/new server attachment handles.
 * Image reload recovery assigns a fresh storage id, while generic files can
 * retain the original upload handle. Both variants require the same exact
 * type/name/MIME/size identity and private byte commitments, even when their
 * ids are equal. Otherwise a compact/review rejection can strand an unchanged
 * generic attachment, or a same-byte file can be substituted for an image.
 */
function readMatchingRetryAttachmentPairs(
  command: UserTurnMessageCommand,
  persistedPayloadJson: string,
): ReadonlyArray<{
  readonly original: RetryAttachmentIdentity;
  readonly retry: RetryAttachmentIdentity;
}> | null {
  const payload = parseRecordJson(persistedPayloadJson);
  if (payload?.role !== "user" || payload.text !== command.message.text) {
    return null;
  }

  const persistedAttachmentsRaw = payload.attachments ?? [];
  if (!Array.isArray(persistedAttachmentsRaw)) {
    return null;
  }
  const persistedAttachments = persistedAttachmentsRaw.map(readRetryAttachmentIdentity);
  if (persistedAttachments.some((attachment) => attachment === null)) {
    return null;
  }
  if (persistedAttachments.length !== command.message.attachments.length) {
    return null;
  }

  const pairs = command.message.attachments.map((attachment, index) => {
    const persisted = persistedAttachments[index];
    const retry = readRetryAttachmentIdentity(attachment);
    if (
      persisted === null ||
      persisted === undefined ||
      retry === null ||
      persisted.type !== retry.type ||
      persisted.name !== retry.name ||
      persisted.mimeType !== retry.mimeType ||
      persisted.sizeBytes !== retry.sizeBytes
    ) {
      return null;
    }
    return { original: persisted, retry } as const;
  });
  return pairs.some((pair) => pair === null)
    ? null
    : (pairs as ReadonlyArray<{
        readonly original: RetryAttachmentIdentity;
        readonly retry: RetryAttachmentIdentity;
      }>);
}

interface ReserveThreadForHardDeleteEnvelope extends ThreadHardDeleteFence {
  readonly kind: "reserve-thread-for-hard-delete";
  readonly result: Deferred.Deferred<void, OrchestrationThreadHardDeleteError>;
}

interface RetireThreadForHardDeleteEnvelope extends ThreadHardDeleteFence {
  readonly kind: "retire-thread-for-hard-delete";
  readonly result: Deferred.Deferred<void, OrchestrationThreadHardDeleteError>;
}

interface PurgeHardDeletedThreadEnvelope {
  readonly kind: "purge-hard-deleted-thread";
  readonly threadId: ThreadId;
  readonly result: Deferred.Deferred<
    { readonly deleted: true },
    OrchestrationThreadHardDeleteError
  >;
}

type EngineEnvelope =
  | CommandEnvelope
  | ReserveThreadForHardDeleteEnvelope
  | RetireThreadForHardDeleteEnvelope
  | PurgeHardDeletedThreadEnvelope;

function commandToAggregateRef(
  command: OrchestrationCommand,
  readModel?: OrchestrationReadModel,
): {
  readonly aggregateKind: "project" | "thread";
  readonly aggregateId: ProjectId | ThreadId;
} {
  switch (command.type) {
    // Group commands are filed on the owner thread's stream (matching their
    // events), so hard-delete retirement of the owner fences them as well.
    case "thread.group.create":
      return { aggregateKind: "thread", aggregateId: command.ownerThreadId };
    case "thread.group.delete":
    case "thread.group.restore":
    case "thread.group.purge":
    case "thread.group.meta.update": {
      const owner = readModel?.threadGroups?.find((group) => group.id === command.groupId);
      return {
        aggregateKind: "thread",
        aggregateId: owner?.ownerThreadId ?? ThreadId.make(command.groupId),
      };
    }
    case "project.create":
    case "project.meta.update":
    case "project.delete":
      return {
        aggregateKind: "project",
        aggregateId: command.projectId,
      };
    case "thread.duplicate":
    case "thread.fork":
    case "thread.fork.commit":
      return {
        aggregateKind: "thread",
        aggregateId: command.targetThreadId,
      };
    default:
      return {
        aggregateKind: "thread",
        aggregateId: command.threadId,
      };
  }
}

/**
 * Remove permanently retired threads from the command read model. Groups they
 * owned go with them and their surviving members return to top level, matching
 * the SQL purge, so no member can point at a group that will never exist again.
 */
function withoutHardDeletedThreads(
  readModel: OrchestrationReadModel,
  threadIds: ReadonlySet<string>,
): OrchestrationReadModel {
  const groups = readModel.threadGroups ?? [];
  const removedGroupIds = new Set(
    groups.filter((group) => threadIds.has(String(group.ownerThreadId))).map((group) => group.id),
  );
  return {
    ...readModel,
    threads: readModel.threads
      .filter((thread) => !threadIds.has(String(thread.id)))
      .map((thread) =>
        thread.groupId && removedGroupIds.has(thread.groupId)
          ? { ...thread, groupId: null }
          : thread,
      ),
    ...(readModel.threadGroups
      ? { threadGroups: groups.filter((group) => !removedGroupIds.has(group.id)) }
      : {}),
  };
}

const COMMAND_READ_MODEL_RETAINED_ACTIVITY_KINDS = new Set<string>([
  "user-input.requested",
  "user-input.resolved",
  "provider.async-questions",
]);

function trimThreadForCommandReadModel(
  thread: OrchestrationReadModel["threads"][number],
): OrchestrationReadModel["threads"][number] {
  const needsMessageTrim = thread.messages.length > 0;
  const needsActivityTrim = thread.activities.some(
    (entry) => !COMMAND_READ_MODEL_RETAINED_ACTIVITY_KINDS.has(entry.kind),
  );
  const needsCheckpointFileTrim = thread.checkpoints.some((entry) => entry.files.length > 0);
  if (!needsMessageTrim && !needsActivityTrim && !needsCheckpointFileTrim) {
    return thread;
  }
  return {
    ...thread,
    ...(needsMessageTrim ? { messages: [] } : {}),
    ...(needsActivityTrim
      ? {
          activities: thread.activities.filter((entry) =>
            COMMAND_READ_MODEL_RETAINED_ACTIVITY_KINDS.has(entry.kind),
          ),
        }
      : {}),
    ...(needsCheckpointFileTrim
      ? {
          checkpoints: thread.checkpoints.map((entry) =>
            entry.files.length > 0 ? { ...entry, files: [] } : entry,
          ),
        }
      : {}),
  };
}

/**
 * Advances the in-memory command decision cache without retaining full message
 * bodies, non-question tool/reasoning activities, or checkpoint file lists.
 * Matches `getCommandReadModel()` at startup: fork and question commands
 * hydrate their exact bounded source records from SQLite under the writer lock.
 */
export function projectCommandReadModelEvent(
  readModel: OrchestrationReadModel,
  event: OrchestrationEvent,
): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError, never> {
  if (
    event.type === "thread.message-sent" ||
    event.type === "thread.message.assistant-repair-applied"
  ) {
    const threadId = event.payload.threadId;
    const threadIndex = readModel.threads.findIndex((thread) => thread.id === threadId);
    if (threadIndex === -1) {
      return Effect.succeed({
        ...readModel,
        snapshotSequence: event.sequence,
        updatedAt: event.occurredAt,
      });
    }
    const existing = readModel.threads[threadIndex]!;
    const nextThreads =
      existing.updatedAt === event.occurredAt
        ? readModel.threads
        : readModel.threads.map((thread, index) =>
            index === threadIndex ? { ...thread, updatedAt: event.occurredAt } : thread,
          );
    return Effect.succeed({
      ...readModel,
      snapshotSequence: event.sequence,
      updatedAt: event.occurredAt,
      threads: nextThreads,
    });
  }

  if (
    event.type === "thread.activity-appended" &&
    !COMMAND_READ_MODEL_RETAINED_ACTIVITY_KINDS.has(event.payload.activity.kind)
  ) {
    const threadId = event.payload.threadId;
    const threadIndex = readModel.threads.findIndex((thread) => thread.id === threadId);
    if (threadIndex === -1) {
      return Effect.succeed({
        ...readModel,
        snapshotSequence: event.sequence,
        updatedAt: event.occurredAt,
      });
    }
    const existing = readModel.threads[threadIndex]!;
    const nextThreads =
      existing.updatedAt === event.occurredAt
        ? readModel.threads
        : readModel.threads.map((thread, index) =>
            index === threadIndex ? { ...thread, updatedAt: event.occurredAt } : thread,
          );
    return Effect.succeed({
      ...readModel,
      snapshotSequence: event.sequence,
      updatedAt: event.occurredAt,
      threads: nextThreads,
    });
  }

  if (event.type === "thread.turn-diff-completed" && event.payload.files.length > 0) {
    return projectEvent(readModel, {
      ...event,
      payload: {
        ...event.payload,
        files: [],
      },
    });
  }

  if (event.type === "thread.forked" || event.type === "thread.duplicated") {
    const targetThreadId = event.payload.targetThreadId;
    return projectEvent(readModel, event).pipe(
      Effect.map((projected) => ({
        ...projected,
        threads: projected.threads.map((thread) =>
          thread.id === targetThreadId ? trimThreadForCommandReadModel(thread) : thread,
        ),
      })),
    );
  }

  return projectEvent(readModel, event);
}

const makeOrchestrationEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* OrchestrationEventStore;
  const commandReceiptRepository = yield* OrchestrationCommandReceiptRepository;
  const projectionPipeline = yield* OrchestrationProjectionPipeline;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const readRuntimeRecoveryBarrier = yield* makeRuntimeRecoveryBarrierReader;
  const plugins = Option.getOrUndefined(yield* Effect.serviceOption(BehaviorPlugins));
  const wakeObservers = (event: OrchestrationEvent) => {
    // Deliver from committed, bounded SQL pages. Streaming deltas never
    // enqueue work or retain payloads on behalf of a plugin.
    switch (event.type) {
      case "thread.session-set":
      case "thread.turn-diff-completed":
      case "thread.turn-interrupt-requested":
      case "thread.reverted":
      case "thread.deleted":
      case "thread.archived":
      case "thread.unarchived":
        plugins?.wake();
    }
  };
  const providers = Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry));

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  let commandReadModel = createEmptyReadModel(yield* nowIso);

  const commandQueue = yield* Queue.unbounded<EngineEnvelope>();
  const eventPubSub = yield* PubSub.unbounded<OrchestrationEvent>();
  // Contains only hard deletes whose projection rows have not yet been
  // purged (including a crash between retire and purge). This bounded-by-live-
  // projections set prevents receipt replay from reporting an old accepted
  // command after the retirement envelope has linearized.
  const hardDeleteRetiringThreadIds = new Set<string>();
  // Deletions already committed to, whose provider and ingestion fences may be
  // in place before the tombstone. Those fences last for the process lifetime,
  // so a failed deletion keeps its reservation: the chat stays in Trash, where
  // it can be deleted again, instead of coming back unable to run.
  const hardDeleteReservedThreadIds = new Set<string>();
  const commandCounters = yield* Ref.make({
    acceptedCommandCount: 0,
    rejectedCommandCount: 0,
    failedCommandCount: 0,
  });

  const assertUserMessageIdentityAvailable = Effect.fn(
    "OrchestrationEngine.assertUserMessageIdentityAvailable",
  )(function* (command: UserTurnMessageCommand) {
    // A terminal steer recovery is server-authored and intentionally reuses
    // the original canonical message. Client schemas cannot author this guard.
    if (command.type === "thread.turn.steer" && command.terminalRecovery !== undefined) {
      return;
    }

    // The command read model caps messages for memory safety and checkpoint
    // revert can remove rows from the detail projection. The append-only event
    // stream remains authoritative, while migration 68's compact sequence
    // ledger keeps normal admission independent of total event-store size.
    // Existing installations are hydrated one selected thread at a time only
    // after readiness, never by a database-wide startup migration.
    const readIdentity = readLatestMessageIdentity(sql, {
      threadId: command.threadId,
      messageId: command.message.messageId,
    }).pipe(
      Effect.mapError(
        toPersistenceSqlError("OrchestrationEngine.assertUserMessageIdentityAvailable:read"),
      ),
    );
    let existing: PersistedMessageIdentity | undefined = yield* readIdentity;
    if (
      existing === undefined &&
      commandReadModel.threads.some((thread) => thread.id === command.threadId)
    ) {
      yield* hydrateLegacyMessageIdentitiesForThread(sql, command.threadId).pipe(
        Effect.mapError(
          toPersistenceSqlError("OrchestrationEngine.assertUserMessageIdentityAvailable:hydrate"),
        ),
      );
      existing = yield* readIdentity;
    }
    if (existing === undefined) {
      return;
    }

    const privateBody = yield* astreaRetryBody(
      sql,
      command.threadId,
      command.message.messageId,
      existing.sequence,
    ).pipe(
      Effect.mapError(
        () =>
          new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail: "Could not verify the original AstreaAI message.",
          }),
      ),
    );
    const attachmentPairs = readMatchingRetryAttachmentPairs(
      command,
      privateBody ?? existing.payloadJson,
    );
    if (attachmentPairs === null) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Message identity is already bound to different content in this thread.",
      });
    }

    // Metadata equality is insufficient: different files can share a name,
    // MIME, and byte count. Both ids must have private commitments recorded by
    // Cafe's authenticated upload normalizer, and every digest must match. Old
    // rows intentionally have no backfilled commitment and therefore fail
    // closed rather than trusting mutable files after the fact.
    const attachmentContentMatches = yield* Effect.forEach(
      attachmentPairs,
      ({ original, retry }) =>
        privateBody !== undefined
          ? Effect.gen(function* () {
              const first = yield* readAstreaAttachment(sql, original.id, command.threadId);
              const latest = yield* readAstreaAttachment(sql, retry.id, command.threadId);
              return first.bytes.equals(latest.bytes);
            }).pipe(Effect.orElseSucceed(() => false))
          : haveSameAttachmentContent(sql, {
              threadId: command.threadId,
              originalAttachmentId: original.id,
              originalSizeBytes: original.sizeBytes,
              retryAttachmentId: retry.id,
              retrySizeBytes: retry.sizeBytes,
            }),
      { concurrency: 1 },
    );
    if (attachmentContentMatches.some((matches) => !matches)) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Message identity is already bound to different content in this thread.",
      });
    }

    // A new command id may reuse the canonical message only after Cafe itself
    // records that the prior Codex steer is queued for retry. Requiring the
    // marker to be newer than the latest message event consumes the authority
    // exactly once: after a retry is accepted, an older failure cannot license
    // another replay.
    const retryableFailureRows = yield* sql<PersistedSequenceRow>`
      SELECT sequence
      FROM orchestration_events
      WHERE aggregate_kind = 'thread'
        AND stream_id = ${command.threadId}
        AND event_type = 'thread.activity-appended'
        AND actor_kind = 'server'
        AND sequence > ${existing.sequence}
        AND json_extract(payload_json, '$.activity.kind') = 'provider.turn.steer.failed'
        AND json_extract(payload_json, '$.activity.payload.messageId') = ${command.message.messageId}
        AND json_extract(payload_json, '$.activity.payload.retryableFollowUp') = 1
      ORDER BY sequence DESC
      LIMIT 1
    `;
    const retryableFailure = retryableFailureRows[0];
    if (retryableFailure === undefined) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Message identity has already been used in this thread.",
      });
    }

    // Accepted is a provider ACK; recovered and delivered cover the two
    // terminal-boundary completion paths. Any of them consumes the retryable
    // failure and prevents an old marker from authorizing a duplicate send.
    const successfulReceiptRows = yield* sql<PersistedSequenceRow>`
      SELECT sequence
      FROM orchestration_events
      WHERE aggregate_kind = 'thread'
        AND stream_id = ${command.threadId}
        AND event_type = 'thread.activity-appended'
        AND actor_kind = 'server'
        AND sequence > ${retryableFailure.sequence}
        AND json_extract(payload_json, '$.activity.payload.messageId') = ${command.message.messageId}
        AND json_extract(payload_json, '$.activity.kind') IN (
          'provider.turn.steer.accepted',
          'provider.turn.steer.recovered',
          'provider.turn.steer.delivered'
        )
      ORDER BY sequence ASC
      LIMIT 1
    `;
    if (successfulReceiptRows.length > 0) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Message identity was already delivered to the provider.",
      });
    }
  });

  const assertFollowUpMessageIdentityAvailable = Effect.fn(
    "OrchestrationEngine.assertFollowUpMessageIdentityAvailable",
  )(function* (
    command: Extract<OrchestrationCommand, { readonly type: "thread.follow-up.enqueue" }>,
  ) {
    // The command read model deliberately omits thread.messages, so decider.ts
    // cannot observe persisted message identities during enqueue. Verify exact
    // indexed message identity storage before committing the queued item so
    // collisions reject at enqueue rather than stranding later queue dispatch.
    const existingProjected = yield* sql<{ readonly present: number }>`
      SELECT 1 AS "present"
      FROM projection_thread_messages
      WHERE thread_id = ${command.threadId}
        AND message_id = ${command.itemId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        toPersistenceSqlError(
          "OrchestrationEngine.assertFollowUpMessageIdentityAvailable:projection",
        ),
      ),
    );
    if (existingProjected.length > 0) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: `Queued follow-up '${command.itemId}' already exists.`,
      });
    }

    const readIdentity = readLatestMessageIdentity(sql, {
      threadId: command.threadId,
      messageId: MessageId.make(command.itemId),
    }).pipe(
      Effect.mapError(
        toPersistenceSqlError("OrchestrationEngine.assertFollowUpMessageIdentityAvailable:read"),
      ),
    );
    let existing: PersistedMessageIdentity | undefined = yield* readIdentity;
    if (
      existing === undefined &&
      commandReadModel.threads.some((thread) => thread.id === command.threadId)
    ) {
      yield* hydrateLegacyMessageIdentitiesForThread(sql, command.threadId).pipe(
        Effect.mapError(
          toPersistenceSqlError(
            "OrchestrationEngine.assertFollowUpMessageIdentityAvailable:hydrate",
          ),
        ),
      );
      existing = yield* readIdentity;
    }
    if (existing !== undefined) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: `Queued follow-up '${command.itemId}' already exists.`,
      });
    }
  });

  const projectEventsOntoReadModel = (
    baseReadModel: OrchestrationReadModel,
    events: ReadonlyArray<OrchestrationEvent>,
  ): Effect.Effect<OrchestrationReadModel, OrchestrationProjectorDecodeError, never> =>
    Effect.gen(function* () {
      let nextReadModel = baseReadModel;
      for (const event of events) {
        nextReadModel = yield* projectCommandReadModelEvent(nextReadModel, event);
      }
      return nextReadModel;
    });

  const processEnvelope = (envelope: CommandEnvelope): Effect.Effect<void> => {
    const dispatchStartSequence = commandReadModel.snapshotSequence;
    let processingStartedAtMs = 0;
    const aggregateRef = commandToAggregateRef(envelope.command, commandReadModel);
    const baseMetricAttributes = {
      commandType: envelope.command.type,
      aggregateKind: aggregateRef.aggregateKind,
    } as const;
    const reconcileReadModelAfterDispatchFailure = Effect.gen(function* () {
      const persistedEvents = yield* Stream.runCollect(
        eventStore.readFromSequence(dispatchStartSequence),
      ).pipe(Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)));
      if (persistedEvents.length === 0) {
        return;
      }

      commandReadModel = yield* projectEventsOntoReadModel(commandReadModel, persistedEvents);

      for (const persistedEvent of persistedEvents) {
        yield* PubSub.publish(eventPubSub, persistedEvent);
        wakeObservers(persistedEvent);
      }
    });

    return Effect.exit(
      Effect.gen(function* () {
        processingStartedAtMs = yield* Clock.currentTimeMillis;
        yield* Effect.annotateCurrentSpan({
          "orchestration.command_id": envelope.command.commandId,
          "orchestration.command_type": envelope.command.type,
          "orchestration.aggregate_kind": aggregateRef.aggregateKind,
          "orchestration.aggregate_id": aggregateRef.aggregateId,
        });

        if (
          aggregateRef.aggregateKind === "thread" &&
          hardDeleteRetiringThreadIds.has(String(aggregateRef.aggregateId))
        ) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: "Thread identity is permanently retired.",
          });
        }

        const existingReceipt = yield* commandReceiptRepository.getByCommandId({
          commandId: envelope.command.commandId,
        });
        if (Option.isSome(existingReceipt)) {
          if (existingReceipt.value.status === "accepted") {
            return {
              sequence: existingReceipt.value.resultSequence,
            };
          }
          return yield* new OrchestrationCommandPreviouslyRejectedError({
            commandId: envelope.command.commandId,
            detail: existingReceipt.value.error ?? "Previously rejected.",
          });
        }

        if (isUserTurnMessageCommand(envelope.command)) {
          yield* assertUserMessageIdentityAvailable(envelope.command);
        }

        if (
          envelope.command.type === "thread.session.set" &&
          envelope.command.requiresNoPendingTurnStart === true
        ) {
          // An unscoped native watch can observe an idle lifecycle tuple before
          // an automatic continuation is admitted, then wait in this queue.
          // Unlike ordinary turn starts, that continuation can leave the tuple
          // unchanged while its pending message is durable. Recheck the exact
          // pending projection here, inside the same serial worker that commits
          // the session update, so an old watch cannot consume that new intent.
          // Receipt lookup deliberately precedes this admission-only condition:
          // a previously accepted command must replay its receipt, not mutate
          // the session again or reinterpret a newer pending turn as its own.
          const pendingTurnStarts = yield* sql<{ readonly present: number }>`
            SELECT 1 AS "present"
            FROM projection_turns
              INDEXED BY idx_projection_turns_thread_requested
            WHERE thread_id = ${envelope.command.threadId}
              AND turn_id IS NULL
              AND state = 'pending'
              AND pending_message_id IS NOT NULL
              AND checkpoint_turn_count IS NULL
            ORDER BY requested_at DESC
            LIMIT 1
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("OrchestrationEngine.processEnvelope:pendingTurnStart"),
            ),
          );
          if (pendingTurnStarts.length > 0) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: envelope.command.type,
              detail: SESSION_LIFECYCLE_SUPERSEDED,
            });
          }
        }

        // Serialized command admission linearizes this durable check before
        // any later Stop/start/settings command. The provider reactor repeats
        // it immediately before I/O, covering controls accepted after this
        // intent commits while the provider side effect is still pending.
        const runtimeRecoveryBarrierVerified =
          envelope.command.type === "thread.turn.start" &&
          envelope.command.runtimeRecovery !== undefined
            ? yield* readRuntimeRecoveryBarrier({
                ...envelope.command.runtimeRecovery,
                threadId: envelope.command.threadId,
              })
            : false;
        if (
          envelope.command.type === "thread.session.set" &&
          envelope.command.expectedTurnStartIntentSequence !== undefined
        ) {
          // A reactor's earlier read cannot fence a Stop accepted while this
          // failure update waited in the command queue. In particular, stopping
          // a session need not mutate its lifecycle tuple immediately. Compare
          // the latest exact durable intent here, in the same serialized worker
          // that decides and commits the update, before emitting any event.
          const [latestControl] = yield* sql<{
            sequence: number;
            event_type: string;
          }>`
            SELECT sequence, event_type
            FROM orchestration_runtime_recovery_controls
              INDEXED BY idx_runtime_recovery_controls_thread_sequence
            WHERE thread_id = ${envelope.command.threadId}
            ORDER BY sequence DESC
            LIMIT 1
          `.pipe(
            Effect.mapError(
              toPersistenceSqlError("OrchestrationEngine.processEnvelope:turnStartIntent"),
            ),
          );
          if (
            latestControl?.sequence !== envelope.command.expectedTurnStartIntentSequence ||
            latestControl.event_type !== "thread.turn-start-requested"
          ) {
            return yield* new OrchestrationCommandInvariantError({
              commandType: envelope.command.type,
              detail: SESSION_LIFECYCLE_SUPERSEDED,
            });
          }
        }
        let codexFailedRootVerified = false;
        let codexFailedRootGenerationTransferVerified = false;
        let codexRecoveryAcceptedVerified = false;
        if (
          envelope.command.type === "thread.session.set" &&
          (envelope.command.codexFailedRoot !== undefined ||
            envelope.command.codexRecoveryAccepted !== undefined)
        ) {
          const command = envelope.command;
          const failed = command.codexFailedRoot ?? command.codexRecoveryAccepted!;
          // Verify immutable receipt authority inside the same serial boundary
          // as the lifecycle CAS. Provider warning content, an ACK projection,
          // or a caller-selected pending message never grants this association.
          const rows = yield* sql<{
            readonly payloadJson: string;
            readonly previousRuntimeId: string | null;
            readonly conversationCommitment: string | null;
            readonly attemptedConversationCommitment: string | null;
            readonly attemptedInstanceId: string | null;
            readonly attemptedRuntimeId: string | null;
          }>`
            SELECT intent.payload_json AS "payloadJson",
              json_extract(receipt.payload_json, '$.activity.payload.previousSubagentRuntimeId') AS "previousRuntimeId",
              json_extract(receipt.payload_json, '$.activity.payload.nativeConversationCommitment') AS "conversationCommitment",
              json_extract(attempt.payload_json, '$.activity.payload.nativeConversationCommitment') AS "attemptedConversationCommitment",
              json_extract(attempt.payload_json, '$.activity.payload.providerInstanceId') AS "attemptedInstanceId",
              json_extract(attempt.payload_json, '$.activity.payload.subagentRuntimeId') AS "attemptedRuntimeId"
            FROM orchestration_events AS intent
            JOIN orchestration_events AS attempt ON attempt.command_id = ${`server:runtime-recovery-attempt:${failed.intentSequence}`}
            JOIN orchestration_events AS receipt ON receipt.command_id = ${codexTransientAcceptanceCommandId(command.threadId, failed.turnId)}
            WHERE intent.sequence = ${failed.intentSequence} AND intent.aggregate_kind = 'thread'
              AND intent.stream_id = ${command.threadId} AND intent.actor_kind = 'server'
              AND intent.event_type = 'thread.turn-start-requested'
              AND attempt.aggregate_kind = 'thread' AND attempt.stream_id = ${command.threadId}
              AND attempt.actor_kind = 'server' AND attempt.event_type = 'thread.activity-appended'
              AND json_extract(attempt.payload_json, '$.activity.kind') = 'runtime.warning'
              AND json_extract(attempt.payload_json, '$.activity.turnId') = ${failed.previousTurnId}
              AND json_extract(attempt.payload_json, '$.activity.payload.recovery') = 'codex-transient-continuation-attempted'
              AND json_extract(attempt.payload_json, '$.activity.payload.sourceEventSequence') = json_extract(intent.payload_json, '$.runtimeRecovery.sourceEventSequence')
              AND json_type(attempt.payload_json, '$.activity.payload.attemptOwnerId') = 'text'
              AND receipt.aggregate_kind = 'thread' AND receipt.stream_id = ${command.threadId}
              AND receipt.actor_kind = 'server' AND receipt.event_type = 'thread.activity-appended'
              AND json_extract(receipt.payload_json, '$.activity.kind') = 'runtime.warning'
              AND json_extract(receipt.payload_json, '$.activity.turnId') = ${failed.turnId}
              AND json_extract(receipt.payload_json, '$.activity.payload.recovery') = 'codex-transient-continuation-accepted'
              AND json_extract(receipt.payload_json, '$.activity.payload.recoveryIntentSequence') = ${failed.intentSequence}
              AND json_extract(receipt.payload_json, '$.activity.payload.providerInstanceId') = ${command.session.providerInstanceId ?? null}
              AND json_extract(receipt.payload_json, '$.activity.payload.subagentRuntimeId') = ${command.session.subagentRuntimeId ?? null}
              AND json_extract(receipt.payload_json, '$.activity.payload.attemptOwnerId') = json_extract(attempt.payload_json, '$.activity.payload.attemptOwnerId')
              AND EXISTS (SELECT 1 FROM projection_turns WHERE thread_id = ${command.threadId}
                AND pending_message_id = ${failed.messageId} AND (turn_id IS NULL OR turn_id = ${failed.turnId}))
            LIMIT 1
          `.pipe(Effect.mapError(toPersistenceSqlError("OrchestrationEngine.codexFailedRoot")));
          const payload = rows[0] === undefined ? null : parseRecordJson(rows[0].payloadJson);
          if (Schema.is(ThreadTurnStartRequestedPayload)(payload)) {
            const recovery = payload.runtimeRecovery;
            const native = recovery?.codexTransientFailure;
            const receipt = rows[0];
            // A cold restart transfers only a positively accepted generation
            // from this old immutable intent. Neither a new session field nor
            // arbitrary activity JSON is independent replacement authority.
            const transferred =
              native !== undefined &&
              receipt !== undefined &&
              receipt.previousRuntimeId === native.subagentRuntimeId &&
              native.subagentRuntimeId !== command.session.subagentRuntimeId &&
              receipt.attemptedRuntimeId === native.subagentRuntimeId &&
              receipt.attemptedInstanceId === native.providerInstanceId &&
              typeof receipt.conversationCommitment === "string" &&
              /^[0-9a-f]{64}$/.test(receipt.conversationCommitment) &&
              receipt.conversationCommitment === receipt.attemptedConversationCommitment &&
              (command.expectedSubagentRuntimeId === native.subagentRuntimeId ||
                command.expectedSubagentRuntimeId === command.session.subagentRuntimeId);
            codexFailedRootVerified =
              payload.threadId === command.threadId &&
              payload.messageId === failed.messageId &&
              payload.createdAt === failed.requestedAt &&
              recovery?.turnId === failed.previousTurnId &&
              native !== undefined &&
              native?.providerInstanceId === command.session.providerInstanceId &&
              (transferred ||
                (receipt?.previousRuntimeId === null &&
                  native.subagentRuntimeId === command.session.subagentRuntimeId)) &&
              (yield* readRuntimeRecoveryBarrier({
                ...recovery!,
                threadId: command.threadId,
                recoveryIntentSequence: failed.intentSequence,
              }));
            codexFailedRootGenerationTransferVerified = codexFailedRootVerified && transferred;
            codexRecoveryAcceptedVerified =
              command.codexRecoveryAccepted !== undefined &&
              codexFailedRootGenerationTransferVerified;
          }
        }
        let codexRootReplacementVerified = false;
        if (
          envelope.command.type === "thread.session.set" &&
          envelope.command.codexRootReplacement !== undefined
        ) {
          const replacement = envelope.command.codexRootReplacement;
          // This read and the following decider/projector commit share the
          // engine's serial command worker. A control accepted while the
          // provider ACK/inventory was pending therefore wins atomically, not
          // through unreliable comparisons of provider wall-clock timestamps.
          const barriers = yield* projectionSnapshotQuery.getCodexSteerIntentRecoveryBarriers({
            threadId: envelope.command.threadId,
            sequence: replacement.intentSequence,
            messageId: replacement.messageId,
            expectedTurnId: replacement.expectedTurnId,
          });
          codexRootReplacementVerified =
            barriers.intentVerified &&
            !barriers.sessionStopRequested &&
            !barriers.interruptRequested &&
            !barriers.newerTurnRequested;
        }
        const followUpDispatchCommand =
          envelope.command.type === "thread.follow-up.dispatch" ? envelope.command : undefined;
        const scheduledCommand =
          envelope.command.type === "thread.turn.start" &&
          envelope.command.scheduledFollowUp !== undefined
            ? envelope.command
            : undefined;
        const guardedRevertCommand =
          envelope.command.type === "thread.revert.complete" &&
          envelope.command.expectedControlSequence !== undefined
            ? envelope.command
            : undefined;
        const guardedForkCommand =
          envelope.command.type === "thread.fork.commit" ? envelope.command : undefined;
        const questionResolutionCommand =
          envelope.command.type === "thread.async-questions.resolve" ||
          envelope.command.type === "thread.async-question.answer" ||
          envelope.command.type === "thread.mcp-async-questions.resolve"
            ? envelope.command
            : undefined;
        const nativeQuestionResponseCommand =
          envelope.command.type === "thread.mcp-user-input.respond" ? envelope.command : undefined;
        const privacyFailure = () =>
          new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail:
              "AstreaAI encrypted content could not be verified. Check the account and CLI. Copying a private chat or switching its provider is unsupported.",
          });
        let admittedReadModel = commandReadModel;
        // A duplicate starts with thread.created. Refuse the entire operation
        // before reserving an orphan destination or staging its title.
        if (
          envelope.command.type === "thread.duplicate" ||
          envelope.command.type === "thread.fork" ||
          envelope.command.type === "thread.fork.commit"
        ) {
          yield* checkAstreaCopy(
            sql,
            commandReadModel,
            envelope.command.sourceThreadId,
            envelope.command.targetThreadId,
          ).pipe(Effect.mapError(privacyFailure));
        }
        if (
          envelope.command.type === "thread.follow-up.dispatch" ||
          envelope.command.type === "thread.follow-up.send-now"
        ) {
          const id = envelope.command.threadId;
          const target = commandReadModel.threads.find((t) => t.id === id);
          if (target?.queuedFollowUps?.length) {
            const items = yield* resolveAstreaQueue(sql, id, target.queuedFollowUps).pipe(
              Effect.mapError(privacyFailure),
            );
            admittedReadModel = {
              ...commandReadModel,
              threads: commandReadModel.threads.map((t) =>
                t === target ? { ...target, queuedFollowUps: items } : t,
              ),
            };
          }
        }
        const decide = (
          scheduledFollowUpVerified = false,
          readModel = admittedReadModel,
          followUpQueueDispatchVerified = false,
        ) =>
          decideOrchestrationCommand({
            command: envelope.command,
            readModel,
            runtimeRecoveryBarrierVerified,
            codexRootReplacementVerified,
            codexFailedRootVerified,
            codexFailedRootGenerationTransferVerified,
            codexRecoveryAcceptedVerified,
            scheduledFollowUpVerified,
            followUpQueueDispatchVerified,
          });
        // Ordinary commands retain their existing decision boundary. An
        // unattended occurrence additionally claims its exact schedule/run
        // revision inside the event transaction. A concurrent Pause/edit or
        // second backend therefore cannot leave an accepted event without the
        // matching durable authority, or consume authority without its event.
        // Provider-native rewind completion has a separate compare-and-swap:
        // its original revert intent must remain the newest durable control.
        // Defer its decision until that authority is checked under the writer.
        const ordinaryEventBase =
          scheduledCommand === undefined &&
          followUpDispatchCommand === undefined &&
          guardedRevertCommand === undefined &&
          guardedForkCommand === undefined &&
          questionResolutionCommand === undefined &&
          nativeQuestionResponseCommand === undefined
            ? yield* decide()
            : undefined;
        if (envelope.command.type === "thread.follow-up.enqueue") {
          yield* assertFollowUpMessageIdentityAvailable(envelope.command);
        }
        // Stage ordinary turns before acquiring the SQLite writer. If commit
        // is interrupted only AstreaAI can have an unreferenced encrypted item.
        const prepare = (
          planned: Omit<OrchestrationEvent, "sequence">,
          model: OrchestrationReadModel,
        ) => prepareAstreaEvent(sql, model, planned).pipe(Effect.mapError(privacyFailure));
        const prepared =
          ordinaryEventBase === undefined
            ? undefined
            : yield* Effect.forEach(
                Array.isArray(ordinaryEventBase) ? ordinaryEventBase : [ordinaryEventBase],
                (event) => prepare(event, admittedReadModel),
              );
        const operations = plugins
          ? promptOperations(ordinaryEventBase, envelope.command.type)
          : [];
        // Deferred decisions refresh a single thread in place. Resolve its
        // index before taking the writer and read its final settings below.
        const admissionThreadIndex =
          operations.length === 0
            ? -1
            : admittedReadModel.threads.findIndex(
                (thread) => thread.id === aggregateRef.aggregateId,
              );
        const committedCommand = yield* withPromptAdmissionTransaction(
          sql,
          {
            plugins,
            providers,
            operations,
            receipts: commandReceiptRepository,
            receipt: {
              ...aggregateRef,
              commandId: envelope.command.commandId,
              resultSequence: commandReadModel.snapshotSequence,
            },
          },
          Effect.fnUntraced(function* (admission: PromptAdmission | null) {
            let decisionReadModel = admittedReadModel;
            if (questionResolutionCommand !== undefined) {
              // Acquire the writer before reading the exact saved activity.
              // Fresh handled indexes merge even across independent clients;
              // a cache miss or stale cache is never question availability.
              yield* sql`UPDATE projection_threads SET updated_at = updated_at
                  WHERE thread_id = ${questionResolutionCommand.threadId}`;
              // Another backend connection may have changed the mode,
              // model or availability after this engine populated its
              // command cache. Reuse the existing bounded projection query
              // under the writer rather than turning cached intent into
              // present send authority.
              const persistedThread = yield* projectionSnapshotQuery.getThreadShellById(
                questionResolutionCommand.threadId,
              );
              if (Option.isNone(persistedThread))
                return yield* new OrchestrationCommandInvariantError({
                  commandType: questionResolutionCommand.type,
                  detail: "This chat is no longer available for a question response.",
                });
              const activity = yield* readPersistedQuestionActivity(sql, questionResolutionCommand);
              decisionReadModel = {
                ...commandReadModel,
                threads: commandReadModel.threads.map((thread) =>
                  thread.id === questionResolutionCommand.threadId
                    ? {
                        ...thread,
                        ...persistedThread.value,
                        activities: [
                          ...thread.activities.filter(
                            (entry) => entry.id !== questionResolutionCommand.activityId,
                          ),
                          ...(Option.isSome(activity) ? [activity.value] : []),
                        ],
                      }
                    : thread,
                ),
              };
            }
            if (nativeQuestionResponseCommand !== undefined) {
              yield* sql`UPDATE projection_threads SET updated_at = updated_at
                  WHERE thread_id = ${nativeQuestionResponseCommand.threadId}`;
              const persistedThread = yield* projectionSnapshotQuery.getThreadShellById(
                nativeQuestionResponseCommand.threadId,
              );
              if (Option.isNone(persistedThread))
                return yield* new OrchestrationCommandInvariantError({
                  commandType: nativeQuestionResponseCommand.type,
                  detail: "This chat is no longer available for a question response.",
                });
              const activity = yield* readPersistedUserInputActivity(
                sql,
                nativeQuestionResponseCommand,
              );
              decisionReadModel = {
                ...decisionReadModel,
                threads: decisionReadModel.threads.map((thread) =>
                  thread.id === nativeQuestionResponseCommand.threadId
                    ? {
                        ...thread,
                        ...persistedThread.value,
                        activities: [
                          ...thread.activities.filter(
                            (entry) =>
                              !(
                                (entry.kind === "user-input.requested" ||
                                  entry.kind === "user-input.resolved") &&
                                readRecord(entry.payload)?.requestId ===
                                  nativeQuestionResponseCommand.requestId
                              ),
                          ),
                          ...(Option.isSome(activity) ? [activity.value] : []),
                        ],
                      }
                    : thread,
                ),
              };
            }
            if (guardedForkCommand !== undefined) {
              // Reserve the SQLite writer before reading exact source and
              // project authority. This closes same-thread/project races
              // across both queued commands and other database connections.
              yield* sql`UPDATE projection_threads SET updated_at = updated_at
                  WHERE thread_id = ${guardedForkCommand.sourceThreadId}`;
              if (
                (yield* readThreadForkSourceVersion(sql, guardedForkCommand.sourceThreadId)) !==
                guardedForkCommand.sourceVersion
              ) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: guardedForkCommand.type,
                  detail: "The source context changed during native fork preparation. Try again.",
                });
              }
              if (guardedForkCommand.messageCutoff !== undefined) {
                // Startup deliberately omits transcript/checkpoint bodies.
                // Read only this bounded source under the same writer/CAS;
                // an empty command cache is not evidence a message vanished.
                const messageCount = yield* projectionSnapshotQuery.getThreadForkMessageCount(
                  guardedForkCommand.sourceThreadId,
                );
                const source = yield* projectionSnapshotQuery.getThreadDetailById(
                  guardedForkCommand.sourceThreadId,
                );
                if (
                  Option.isNone(source) ||
                  messageCount > 2000 ||
                  messageCount !== source.value.messages.length
                ) {
                  return yield* new OrchestrationCommandInvariantError({
                    commandType: guardedForkCommand.type,
                    detail: "The selected fork has no complete persisted source history.",
                  });
                }
                decisionReadModel = {
                  ...commandReadModel,
                  threads: commandReadModel.threads.map((thread) =>
                    thread.id === guardedForkCommand.sourceThreadId ? source.value : thread,
                  ),
                };
              }
            }
            if (guardedRevertCommand !== undefined) {
              // A deferred SQLite transaction is not yet a writer. Take the
              // writer before reading authority so a second connection cannot
              // accept a prompt, settings change or Stop between this read
              // and publication of the destructive thread.reverted event.
              // This leaves the indexing completeness boundary unchanged.
              yield* sql`UPDATE orchestration_runtime_recovery_control_state
                  SET singleton = singleton WHERE singleton = 1`;
              const [latestControl] = yield* sql<{ sequence: number }>`
                  SELECT sequence FROM orchestration_runtime_recovery_controls
                    INDEXED BY idx_runtime_recovery_controls_thread_sequence
                  WHERE thread_id = ${guardedRevertCommand.threadId}
                  ORDER BY sequence DESC LIMIT 1
                `;
              // Missing authority is a refusal, including expected zero.
              // Receipt replays were handled above and do not repeat this
              // destructive transition after its own event changes the head.
              if (latestControl?.sequence !== guardedRevertCommand.expectedControlSequence) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: guardedRevertCommand.type,
                  detail:
                    "Conversation rewind completion was superseded by a newer thread control.",
                });
              }
            }
            const eventBase =
              ordinaryEventBase ??
              (yield* decide(
                scheduledCommand !== undefined &&
                  (yield* verifyScheduledFollowUpAdmission(scheduledCommand).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                  )),
                decisionReadModel,
                followUpDispatchCommand !== undefined &&
                  (yield* verifyFollowUpQueueDispatchAdmission(followUpDispatchCommand).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                  )),
              ));
            const eventBases = Array.isArray(eventBase) ? eventBase : [eventBase];
            if (
              envelope.command.type === "thread.follow-up.dispatch" ||
              envelope.command.type === "thread.follow-up.send-now"
            ) {
              const followUpThreadId = envelope.command.threadId;
              const followUpCommandId = envelope.command.commandId;
              const sentMessageEvent = eventBases.find(
                (
                  event,
                ): event is Omit<
                  Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
                  "sequence"
                > => event.type === "thread.message-sent",
              );
              if (sentMessageEvent) {
                const targetThread = decisionReadModel.threads.find(
                  (thread) => thread.id === followUpThreadId,
                );
                yield* assertUserMessageIdentityAvailable({
                  type: "thread.turn.start",
                  commandId: followUpCommandId,
                  threadId: sentMessageEvent.payload.threadId,
                  message: {
                    messageId: sentMessageEvent.payload.messageId,
                    role: "user",
                    text: sentMessageEvent.payload.text,
                    attachments: sentMessageEvent.payload.attachments ?? [],
                  },
                  runtimeMode: targetThread?.runtimeMode ?? "full-access",
                  interactionMode: targetThread?.interactionMode ?? "default",
                  createdAt: sentMessageEvent.payload.createdAt,
                });
              }
            }
            if (envelope.command.type === "thread.async-question.answer") {
              const answerCommand = envelope.command;
              // The management command expands into an ordinary message
              // only after its exact saved question was re-read. Apply the
              // same durable message identity/attachment/retry admission
              // used by a direct user submission before appending any part
              // of its atomic answer/handled/notice transaction.
              const message = eventBases.find(
                (
                  event,
                ): event is Omit<
                  Extract<OrchestrationEvent, { type: "thread.message-sent" }>,
                  "sequence"
                > => event.type === "thread.message-sent",
              );
              const target = decisionReadModel.threads.find(
                (thread) => thread.id === answerCommand.threadId,
              );
              if (
                !message ||
                message.type !== "thread.message-sent" ||
                message.payload.role !== "user" ||
                !target
              )
                return yield* new OrchestrationCommandInvariantError({
                  commandType: answerCommand.type,
                  detail: "The question answer has no canonical user message.",
                });
              yield* assertUserMessageIdentityAvailable({
                type: "thread.turn.start",
                commandId: answerCommand.commandId,
                threadId: answerCommand.threadId,
                message: {
                  messageId: message.payload.messageId,
                  role: "user",
                  text: message.payload.text,
                  attachments: message.payload.attachments ?? [],
                },
                runtimeMode: target.runtimeMode,
                interactionMode: target.interactionMode,
                createdAt: answerCommand.createdAt,
              });
            }
            // Checked on the decided events rather than the command, because a
            // group restore also brings back every chat deleted with the group.
            if (
              eventBases.some(
                (event) =>
                  event.type === "thread.restored" &&
                  hardDeleteReservedThreadIds.has(String(event.payload.threadId)),
              )
            ) {
              return yield* new OrchestrationCommandInvariantError({
                commandType: envelope.command.type,
                detail: "This chat is being permanently deleted.",
              });
            }
            if (admission !== null) {
              const denial = promptAdmissionDenial(
                admission,
                eventBases,
                decisionReadModel.threads[admissionThreadIndex],
                yield* Clock.currentTimeMillis,
              );
              if (denial !== null) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: envelope.command.type,
                  detail: denial,
                });
              }
            }
            const committedEvents: OrchestrationEvent[] = [];
            let nextCommandReadModel = decisionReadModel;

            for (const [index, nextEvent] of eventBases.entries()) {
              const staged = prepared
                ? prepared[index]
                : yield* prepare(nextEvent, decisionReadModel);
              const savedEvent = yield* eventStore.append(staged?.redacted ?? nextEvent);
              if (staged)
                yield* linkAstreaEvent(sql, staged.ref, savedEvent.sequence).pipe(
                  Effect.mapError(privacyFailure),
                );
              nextCommandReadModel = yield* projectCommandReadModelEvent(
                nextCommandReadModel,
                savedEvent,
              );
              yield* projectionPipeline.projectEvent(savedEvent);
              if (
                (savedEvent.type === "thread.turn-start-requested" ||
                  savedEvent.type === "thread.turn-steer-requested") &&
                savedEvent.payload.scheduledFollowUp !== undefined
              ) {
                yield* markScheduledFollowUpAdmitted(savedEvent).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
              }
              committedEvents.push(
                staged ? { ...staged.original, sequence: savedEvent.sequence } : savedEvent,
              );
            }
            if (guardedForkCommand !== undefined && decisionReadModel !== commandReadModel) {
              // The fork events affect only the target. Do not retain the
              // temporary source body or expand every thread's startup cache.
              nextCommandReadModel = {
                ...nextCommandReadModel,
                threads: nextCommandReadModel.threads.map((thread) =>
                  thread.id === guardedForkCommand?.sourceThreadId
                    ? commandReadModel.threads.find((source) => source.id === thread.id)!
                    : thread,
                ),
              };
            }

            const lastSavedEvent = committedEvents.at(-1) ?? null;
            if (lastSavedEvent === null) {
              const noopCmd = envelope.command;
              if (
                noopCmd.type === "thread.follow-up.remove" ||
                noopCmd.type === "thread.follow-up.clear" ||
                noopCmd.type === "thread.follow-up.resume"
              ) {
                const noopAcceptedAt =
                  noopCmd.type === "thread.follow-up.remove"
                    ? noopCmd.removedAt
                    : noopCmd.type === "thread.follow-up.clear"
                      ? noopCmd.clearedAt
                      : noopCmd.resumedAt;
                yield* commandReceiptRepository.upsert({
                  commandId: noopCmd.commandId,
                  aggregateKind: "thread",
                  aggregateId: noopCmd.threadId,
                  acceptedAt: noopAcceptedAt,
                  resultSequence: nextCommandReadModel.snapshotSequence,
                  status: "accepted",
                  error: null,
                });
                return {
                  committedEvents: [],
                  lastSequence: nextCommandReadModel.snapshotSequence,
                  nextCommandReadModel,
                } as const;
              }
              return yield* new OrchestrationCommandInvariantError({
                commandType: envelope.command.type,
                detail: "Command produced no events.",
              });
            }

            // A cascade ends on a leaf. Permanently deleting that leaf must
            // not erase the parent's receipt and admit an old Trash or Undo
            // against a new incarnation. Keep the final sequence as the ACK.
            const receiptOwner =
              envelope.command.type === "thread.group.delete" ||
              envelope.command.type === "thread.group.restore"
                ? aggregateRef
                : lastSavedEvent;
            yield* commandReceiptRepository.upsert({
              commandId: envelope.command.commandId,
              aggregateKind: receiptOwner.aggregateKind,
              aggregateId: receiptOwner.aggregateId,
              acceptedAt: lastSavedEvent.occurredAt,
              resultSequence: lastSavedEvent.sequence,
              status: "accepted",
              error: null,
            });

            return {
              committedEvents,
              lastSequence: lastSavedEvent.sequence,
              nextCommandReadModel,
            } as const;
          }),
        ).pipe(
          Effect.catchTag("SqlError", (sqlError) =>
            Effect.fail(
              toPersistenceSqlError("OrchestrationEngine.processEnvelope:transaction")(sqlError),
            ),
          ),
        );

        if ("denial" in committedCommand) {
          return yield* new OrchestrationCommandInvariantError({
            commandType: envelope.command.type,
            detail: committedCommand.denial,
          });
        }
        commandReadModel = committedCommand.nextCommandReadModel;
        for (const [index, event] of committedCommand.committedEvents.entries()) {
          yield* PubSub.publish(eventPubSub, event);
          wakeObservers(event);
          if (index === 0) {
            yield* Metric.update(
              Metric.withAttributes(
                orchestrationCommandAckDuration,
                metricAttributes({
                  ...baseMetricAttributes,
                  ackEventType: event.type,
                }),
              ),
              Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - envelope.startedAtMs)),
            );
          }
        }
        return { sequence: committedCommand.lastSequence };
      }).pipe(Effect.withSpan(`orchestration.command.${envelope.command.type}`)),
    ).pipe(
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : Cause.hasInterruptsOnly(exit.cause)
              ? "interrupt"
              : "failure";
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandDuration,
              metricAttributes(baseMetricAttributes),
            ),
            Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - processingStartedAtMs)),
          );
          yield* Metric.update(
            Metric.withAttributes(
              orchestrationCommandsTotal,
              metricAttributes({
                ...baseMetricAttributes,
                outcome,
              }),
            ),
            1,
          );

          if (Exit.isSuccess(exit)) {
            yield* Ref.update(commandCounters, (current) => ({
              ...current,
              acceptedCommandCount: current.acceptedCommandCount + 1,
            }));
            yield* Deferred.succeed(envelope.result, exit.value);
            return;
          }

          const error = Cause.squash(exit.cause) as OrchestrationDispatchError;
          yield* Ref.update(commandCounters, (current) =>
            isOrchestrationCommandInvariantError(error) ||
            isOrchestrationCommandPreviouslyRejectedError(error)
              ? {
                  ...current,
                  rejectedCommandCount: current.rejectedCommandCount + 1,
                }
              : {
                  ...current,
                  failedCommandCount: current.failedCommandCount + 1,
                },
          );
          if (!isOrchestrationCommandPreviouslyRejectedError(error)) {
            yield* reconcileReadModelAfterDispatchFailure.pipe(
              Effect.catch(() =>
                Effect.logWarning(
                  "failed to reconcile orchestration read model after dispatch failure",
                ).pipe(
                  Effect.annotateLogs({
                    commandId: envelope.command.commandId,
                    snapshotSequence: commandReadModel.snapshotSequence,
                  }),
                ),
              ),
            );

            // Policy refusals already committed their exact receipt in the
            // event transaction. Keep it independent of the error wrapper.
            if (
              isOrchestrationCommandInvariantError(error) &&
              behaviorDenialId(error.detail) === null
            ) {
              yield* commandReceiptRepository
                .upsert({
                  commandId: envelope.command.commandId,
                  aggregateKind: aggregateRef.aggregateKind,
                  aggregateId: aggregateRef.aggregateId,
                  acceptedAt: yield* nowIso,
                  resultSequence: commandReadModel.snapshotSequence,
                  status: "rejected",
                  error: error.message,
                })
                .pipe(Effect.catch(() => Effect.void));
            }
          }

          yield* Deferred.fail(envelope.result, error);
        }),
      ),
    );
  };

  /**
   * Refuse a Trash deletion whose chat was restored, or restored and deleted
   * again, since the owner confirmed it. Runs on the engine worker, so every
   * earlier restore has already been projected.
   */
  const requireExpectedDeletion = (operation: "reserve" | "retire", input: ThreadHardDeleteFence) =>
    Effect.gen(function* () {
      if (!(yield* matchesThreadDeletion(sql, input))) {
        return yield* new OrchestrationThreadHardDeleteError({
          operation,
          detail: "hard-delete-expectation-mismatch",
        });
      }
    });

  const settleHardDeleteFence = (
    operation: "reserve" | "retire",
    result: Deferred.Deferred<void, OrchestrationThreadHardDeleteError>,
    exit: Exit.Exit<void, unknown>,
  ): Effect.Effect<void> => {
    if (Exit.isSuccess(exit)) return Deferred.succeed(result, undefined).pipe(Effect.asVoid);
    const failure = Cause.findErrorOption(exit.cause);
    return Deferred.fail(
      result,
      Option.isSome(failure) && failure.value instanceof OrchestrationThreadHardDeleteError
        ? failure.value
        : new OrchestrationThreadHardDeleteError({
            operation,
            detail: "hard-delete-persistence-failed",
          }),
    ).pipe(Effect.asVoid);
  };

  const processReserveThreadForHardDeleteEnvelope = (
    envelope: ReserveThreadForHardDeleteEnvelope,
  ): Effect.Effect<void> =>
    requireExpectedDeletion("reserve", envelope).pipe(
      Effect.andThen(
        Effect.sync(() => {
          hardDeleteReservedThreadIds.add(String(envelope.threadId));
        }),
      ),
      Effect.exit,
      Effect.flatMap((exit) => settleHardDeleteFence("reserve", envelope.result, exit)),
    );

  const processRetireThreadForHardDeleteEnvelope = (
    envelope: RetireThreadForHardDeleteEnvelope,
  ): Effect.Effect<void> =>
    Effect.exit(
      Effect.gen(function* () {
        const deletedAt = yield* nowIso;
        yield* withWriteTransaction(
          sql,
          Effect.gen(function* () {
            yield* requireExpectedDeletion("retire", envelope);
            yield* sql`
              INSERT INTO hard_deleted_threads (thread_id, deleted_at)
              VALUES (${envelope.threadId}, ${deletedAt})
              ON CONFLICT (thread_id) DO NOTHING
            `;
          }),
        );
        hardDeleteRetiringThreadIds.add(String(envelope.threadId));

        // This mutation is deliberately performed by the same single worker
        // that decides commands. Commands queued before this envelope see the
        // old thread; commands queued after it see an absent, permanently
        // retired identity. No timing assumption or external mutex is needed.
        commandReadModel = withoutHardDeletedThreads(
          {
            ...commandReadModel,
            updatedAt: deletedAt,
          },
          new Set([String(envelope.threadId)]),
        );
      }),
    ).pipe(Effect.flatMap((exit) => settleHardDeleteFence("retire", envelope.result, exit)));

  const processPurgeHardDeletedThreadEnvelope = (
    envelope: PurgeHardDeletedThreadEnvelope,
  ): Effect.Effect<void> =>
    Effect.exit(
      purgeHardDeletedThreadPersistence({ threadId: envelope.threadId }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    ).pipe(
      Effect.flatMap((exit) => {
        if (Exit.isSuccess(exit)) {
          hardDeleteRetiringThreadIds.delete(String(envelope.threadId));
          hardDeleteReservedThreadIds.delete(String(envelope.threadId));
          return Deferred.succeed(envelope.result, exit.value).pipe(Effect.asVoid);
        }
        return Deferred.fail(
          envelope.result,
          new OrchestrationThreadHardDeleteError({
            operation: "purge",
            detail: "hard-delete-persistence-failed",
          }),
        ).pipe(Effect.asVoid);
      }),
    );

  const processEngineEnvelope = (envelope: EngineEnvelope): Effect.Effect<void> => {
    switch (envelope.kind) {
      case "command":
        return processEnvelope(envelope);
      case "reserve-thread-for-hard-delete":
        return processReserveThreadForHardDeleteEnvelope(envelope);
      case "retire-thread-for-hard-delete":
        return processRetireThreadForHardDeleteEnvelope(envelope);
      case "purge-hard-deleted-thread":
        return processPurgeHardDeletedThreadEnvelope(envelope);
    }
  };

  yield* projectionPipeline.bootstrap;
  commandReadModel = yield* projectionSnapshotQuery.getCommandReadModel();
  const hardDeletedThreadRows = yield* sql<{ readonly threadId: string }>`
    SELECT tombstone.thread_id AS "threadId"
    FROM hard_deleted_threads AS tombstone
    INNER JOIN projection_threads AS thread
      ON thread.thread_id = tombstone.thread_id
  `;
  if (hardDeletedThreadRows.length > 0) {
    const hardDeletedThreadIds = new Set(hardDeletedThreadRows.map((row) => row.threadId));
    for (const threadId of hardDeletedThreadIds) {
      hardDeleteRetiringThreadIds.add(threadId);
    }
    commandReadModel = withoutHardDeletedThreads(commandReadModel, hardDeletedThreadIds);
  }

  const worker = Effect.forever(
    Queue.take(commandQueue).pipe(Effect.flatMap(processEngineEnvelope)),
  );
  yield* Effect.forkScoped(worker);
  yield* Effect.logDebug("orchestration engine started").pipe(
    Effect.annotateLogs({ sequence: commandReadModel.snapshotSequence }),
  );

  const readEvents: OrchestrationEngineShape["readEvents"] = (fromSequenceExclusive, limit) =>
    eventStore
      .readFromSequence(fromSequenceExclusive, limit)
      .pipe(
        Stream.mapEffect((event) =>
          resolveAstreaEvent(sql, event).pipe(Effect.orElseSucceed(() => event)),
        ),
      );

  const dispatch: OrchestrationEngineShape["dispatch"] = (command) =>
    Effect.gen(function* () {
      // Internal callers cannot bypass the normalizer and journal raw markers.
      if (
        command.type === "thread.user-input.respond" ||
        command.type === "thread.mcp-user-input.respond"
      ) {
        let unsafe = false;
        try {
          mapCafeSecretAnswerTexts(command.answers, (text) => {
            if (containsCafeSecrets(text)) unsafe = true;
            return text;
          });
        } catch {
          unsafe = true;
        }
        if (unsafe)
          return yield* new OrchestrationCommandInvariantError({
            commandType: command.type,
            detail:
              "Question answers must be valid and Cafe Secrets must be prepared before dispatch.",
          });
      }
      if (
        ((command.type === "thread.turn.start" || command.type === "thread.turn.steer") &&
          containsCafeSecrets(command.message.text)) ||
        ((command.type === "thread.follow-up.enqueue" ||
          command.type === "thread.follow-up.update") &&
          containsCafeSecrets(command.promptText)) ||
        (command.type === "thread.turn.start" &&
          command.titleSeed !== undefined &&
          containsCafeSecrets(command.titleSeed)) ||
        (command.type === "thread.create" && containsCafeSecrets(command.title)) ||
        (command.type === "thread.meta.update" &&
          command.title !== undefined &&
          containsCafeSecrets(command.title)) ||
        (command.type === "thread.async-question.answer" && containsCafeSecrets(command.answer))
      )
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "Cafe Secrets must be prepared before dispatch.",
        });
      const result = yield* Deferred.make<{ sequence: number }, OrchestrationDispatchError>();
      yield* Queue.offer(commandQueue, {
        kind: "command",
        command,
        result,
        startedAtMs: yield* Clock.currentTimeMillis,
      });
      return yield* Deferred.await(result);
    });

  const enqueueHardDeleteFence = (
    kind: "reserve-thread-for-hard-delete" | "retire-thread-for-hard-delete",
    input: ThreadHardDeleteFence,
  ) =>
    Effect.gen(function* () {
      const result = yield* Deferred.make<void, OrchestrationThreadHardDeleteError>();
      yield* Queue.offer(commandQueue, {
        kind,
        threadId: input.threadId,
        expectedDeletedAt: input.expectedDeletedAt,
        expectedDeletionId: input.expectedDeletionId,
        result,
      });
      return yield* Deferred.await(result);
    });

  const reserveThreadForHardDelete: NonNullable<
    OrchestrationEngineShape["reserveThreadForHardDelete"]
  > = (input) => enqueueHardDeleteFence("reserve-thread-for-hard-delete", input);

  const retireThreadForHardDelete: OrchestrationEngineShape["retireThreadForHardDelete"] = (
    input,
  ) => enqueueHardDeleteFence("retire-thread-for-hard-delete", input);

  const purgeHardDeletedThread: OrchestrationEngineShape["purgeHardDeletedThread"] = (input) =>
    Effect.gen(function* () {
      const result = yield* Deferred.make<
        { readonly deleted: true },
        OrchestrationThreadHardDeleteError
      >();
      yield* Queue.offer(commandQueue, {
        kind: "purge-hard-deleted-thread",
        threadId: input.threadId,
        result,
      });
      return yield* Deferred.await(result);
    });

  const diagnosticsSnapshot: OrchestrationEngineShape["diagnosticsSnapshot"] = Effect.gen(
    function* () {
      const counters = yield* Ref.get(commandCounters);
      const commandQueueDepth = yield* Queue.size(commandQueue);
      return {
        ...counters,
        commandQueueDepth,
        commandReadModelSequence: commandReadModel.snapshotSequence,
      };
    },
  );

  return {
    readEvents,
    dispatch,
    // Snapshot the committed model synchronously. A queued mutation may
    // still win before confirmation, so the decider repeats the traversal.
    previewThreadGroupDeletion: (groupId) =>
      Effect.sync(() => readThreadGroupDeletion(commandReadModel, groupId)?.preview ?? null),
    reserveThreadForHardDelete,
    retireThreadForHardDelete,
    purgeHardDeletedThread,
    diagnosticsSnapshot,
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (wsServer, ProviderRuntimeIngestion, CheckpointReactor, etc.)
    // each independently receive all domain events.
    get streamDomainEvents(): OrchestrationEngineShape["streamDomainEvents"] {
      return Stream.fromPubSub(eventPubSub);
    },
  } satisfies OrchestrationEngineShape;
});

export const OrchestrationEngineLive = Layer.effect(
  OrchestrationEngineService,
  makeOrchestrationEngine,
);
