import {
  AxiomCommand,
  ChatAttachment,
  FollowUpQueueBlockedCode,
  FollowUpQueueItemId,
  ModelSelection,
  type OrchestrationQueuedFollowUp,
  ProviderDeliveryPriority,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { attachmentRelativePath } from "../attachmentStore.ts";
import { readAcceptedCodexSteerRecoveryBarriers } from "../orchestration/codexSteerIntentLedger.ts";

// A deterministic indexed journal lookup binds a server-only failure
// activity to both the global control sequence and the minted request UUID.
export const CHECKPOINT_REVERT_SETTLED_PREFIX = "server:checkpoint-revert-settled:";

export interface ThreadFollowUpProjectionState {
  readonly items: readonly OrchestrationQueuedFollowUp[];
  readonly paused: boolean;
}

interface FollowUpRow {
  readonly thread_id: string;
  readonly item_id: string;
  readonly sort_order: number;
  readonly revision: number;
  readonly prompt_text: string;
  readonly attachments_json: string;
  readonly model_selection_json: string;
  readonly delivery_priority: string | null;
  readonly axiom_web_enabled: number | null;
  readonly axiom_command_json: string | null;
  readonly axiom_mcp_revision: number | null;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly queued_at: string;
  readonly updated_at: string;
  readonly blocked_code: string | null;
  readonly blocked_reason: string | null;
}

interface FollowUpStateRow {
  readonly thread_id: string;
  readonly paused: number;
}

const decodeThreadId = Schema.decodeUnknownSync(ThreadId);
const decodeFollowUpItemId = Schema.decodeUnknownSync(FollowUpQueueItemId);
const decodeAttachmentsJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(ChatAttachment)),
);
const encodeAttachmentsJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(ChatAttachment)),
);
const decodeModelSelectionJson = Schema.decodeUnknownSync(Schema.fromJsonString(ModelSelection));
const encodeModelSelectionJson = Schema.encodeSync(Schema.fromJsonString(ModelSelection));
const decodeAxiomCommandJson = Schema.decodeUnknownSync(Schema.fromJsonString(AxiomCommand));
const encodeAxiomCommandJson = Schema.encodeSync(Schema.fromJsonString(AxiomCommand));
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeDeliveryPriority = Schema.decodeUnknownSync(ProviderDeliveryPriority);
const decodeRuntimeMode = Schema.decodeUnknownSync(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownSync(ProviderInteractionMode);
const decodeBlockedCode = Schema.decodeUnknownSync(FollowUpQueueBlockedCode);

const EMPTY_FOLLOW_UP_STATE: ThreadFollowUpProjectionState = {
  items: [],
  paused: false,
};

function decodeFollowUpRow(row: FollowUpRow): OrchestrationQueuedFollowUp {
  return {
    id: decodeFollowUpItemId(row.item_id),
    sortOrder: row.sort_order,
    revision: row.revision,
    promptText: row.prompt_text,
    attachments: decodeAttachmentsJson(row.attachments_json),
    modelSelection: decodeModelSelectionJson(row.model_selection_json),
    ...(row.delivery_priority !== null
      ? { deliveryPriority: decodeDeliveryPriority(row.delivery_priority) }
      : {}),
    ...(row.axiom_web_enabled !== null ? { axiomWebEnabled: row.axiom_web_enabled === 1 } : {}),
    ...(row.axiom_command_json !== null
      ? { axiomCommand: decodeAxiomCommandJson(row.axiom_command_json) }
      : {}),
    ...(row.axiom_mcp_revision !== null ? { axiomMcpRevision: row.axiom_mcp_revision } : {}),
    runtimeMode: decodeRuntimeMode(row.runtime_mode),
    interactionMode: decodeInteractionMode(row.interaction_mode),
    queuedAt: row.queued_at,
    updatedAt: row.updated_at,
    blockedCode: row.blocked_code !== null ? decodeBlockedCode(row.blocked_code) : null,
    blockedReason: row.blocked_reason,
  };
}

/**
 * Read durable follow-up queue items and paused flags across all threads or an
 * explicit set of threads.
 */
export const readThreadFollowUpStates = Effect.fn("readThreadFollowUpStates")(function* (
  sql: SqlClient.SqlClient,
  threadIds?: readonly ThreadId[] | null,
): Effect.fn.Return<Map<ThreadId, ThreadFollowUpProjectionState>, never> {
  if (threadIds !== undefined && threadIds !== null && threadIds.length === 0) {
    return new Map<ThreadId, ThreadFollowUpProjectionState>();
  }

  const filterJson =
    threadIds !== undefined && threadIds !== null ? encodeStringArrayJson([...threadIds]) : null;

  const itemRows =
    filterJson !== null
      ? yield* sql<FollowUpRow>`
          SELECT
            thread_id,
            item_id,
            sort_order,
            revision,
            prompt_text,
            attachments_json,
            model_selection_json,
            delivery_priority,
            axiom_web_enabled,
            axiom_command_json,
            axiom_mcp_revision,
            runtime_mode,
            interaction_mode,
            queued_at,
            updated_at,
            blocked_code,
            blocked_reason
          FROM projection_thread_follow_ups
          WHERE thread_id IN (SELECT value FROM json_each(${filterJson}))
          ORDER BY thread_id ASC, sort_order ASC, queued_at ASC, item_id ASC
        `.pipe(Effect.orDie)
      : yield* sql<FollowUpRow>`
          SELECT
            thread_id,
            item_id,
            sort_order,
            revision,
            prompt_text,
            attachments_json,
            model_selection_json,
            delivery_priority,
            axiom_web_enabled,
            axiom_command_json,
            axiom_mcp_revision,
            runtime_mode,
            interaction_mode,
            queued_at,
            updated_at,
            blocked_code,
            blocked_reason
          FROM projection_thread_follow_ups
          ORDER BY thread_id ASC, sort_order ASC, queued_at ASC, item_id ASC
        `.pipe(Effect.orDie);

  const stateRows =
    filterJson !== null
      ? yield* sql<FollowUpStateRow>`
          SELECT thread_id, paused
          FROM projection_thread_follow_up_state
          WHERE thread_id IN (SELECT value FROM json_each(${filterJson}))
        `.pipe(Effect.orDie)
      : yield* sql<FollowUpStateRow>`
          SELECT thread_id, paused
          FROM projection_thread_follow_up_state
        `.pipe(Effect.orDie);

  const pausedByThreadId = new Map<ThreadId, boolean>();
  for (const stateRow of stateRows) {
    if (stateRow.paused === 1) {
      pausedByThreadId.set(decodeThreadId(stateRow.thread_id), true);
    }
  }

  const itemsByThreadId = new Map<ThreadId, OrchestrationQueuedFollowUp[]>();
  for (const itemRow of itemRows) {
    const threadId = decodeThreadId(itemRow.thread_id);
    const existing = itemsByThreadId.get(threadId);
    const decoded = decodeFollowUpRow(itemRow);
    if (existing) {
      existing.push(decoded);
    } else {
      itemsByThreadId.set(threadId, [decoded]);
    }
  }

  const result = new Map<ThreadId, ThreadFollowUpProjectionState>();
  const allThreadIds = new Set<ThreadId>([...itemsByThreadId.keys(), ...pausedByThreadId.keys()]);
  for (const threadId of allThreadIds) {
    result.set(threadId, {
      items: itemsByThreadId.get(threadId) ?? [],
      paused: pausedByThreadId.get(threadId) ?? false,
    });
  }
  return result;
});

export const readThreadFollowUpState = Effect.fn("readThreadFollowUpState")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.fn.Return<ThreadFollowUpProjectionState, never> {
  const states = yield* readThreadFollowUpStates(sql, [threadId]);
  return states.get(threadId) ?? EMPTY_FOLLOW_UP_STATE;
});

export const readFollowUpItem = Effect.fn("readFollowUpItem")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
) {
  const rows = yield* sql<FollowUpRow>`
    SELECT
      thread_id,
      item_id,
      sort_order,
      revision,
      prompt_text,
      attachments_json,
      model_selection_json,
      delivery_priority,
      axiom_web_enabled,
      axiom_command_json,
      axiom_mcp_revision,
      runtime_mode,
      interaction_mode,
      queued_at,
      updated_at,
      blocked_code,
      blocked_reason
    FROM projection_thread_follow_ups
    WHERE thread_id = ${threadId} AND item_id = ${itemId}
    LIMIT 1
  `;
  const row = rows[0];
  return row ? decodeFollowUpRow(row) : null;
});

export const upsertFollowUpItem = Effect.fn("upsertFollowUpItem")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  item: OrchestrationQueuedFollowUp,
  options?: { readonly prioritize?: boolean },
) {
  const effectiveSortOrder = options?.prioritize ? 0 : item.sortOrder;
  if (options?.prioritize) {
    const existingRows = yield* sql<{ readonly item_id: string }>`
      SELECT item_id
      FROM projection_thread_follow_ups
      WHERE thread_id = ${threadId} AND item_id <> ${item.id}
      ORDER BY sort_order ASC, queued_at ASC, item_id ASC
    `;
    for (let index = 0; index < existingRows.length; index++) {
      const other = existingRows[index];
      if (!other) continue;
      yield* sql`
        UPDATE projection_thread_follow_ups
        SET sort_order = ${index + 1}
        WHERE thread_id = ${threadId} AND item_id = ${other.item_id}
      `;
    }
  }

  const attachmentsJson = encodeAttachmentsJson([...item.attachments]);
  const modelSelectionJson = encodeModelSelectionJson(item.modelSelection);
  const deliveryPriority = item.deliveryPriority ?? null;
  const axiomWebEnabled = item.axiomWebEnabled === undefined ? null : item.axiomWebEnabled ? 1 : 0;
  const axiomCommandJson =
    item.axiomCommand !== undefined ? encodeAxiomCommandJson(item.axiomCommand) : null;
  const axiomMcpRevision = item.axiomMcpRevision ?? null;

  yield* sql`
    INSERT INTO projection_thread_follow_ups (
      thread_id,
      item_id,
      sort_order,
      revision,
      prompt_text,
      attachments_json,
      model_selection_json,
      delivery_priority,
      axiom_web_enabled,
      axiom_command_json,
      axiom_mcp_revision,
      runtime_mode,
      interaction_mode,
      queued_at,
      updated_at,
      blocked_code,
      blocked_reason
    )
    VALUES (
      ${threadId},
      ${item.id},
      ${effectiveSortOrder},
      ${item.revision},
      ${item.promptText},
      ${attachmentsJson},
      ${modelSelectionJson},
      ${deliveryPriority},
      ${axiomWebEnabled},
      ${axiomCommandJson},
      ${axiomMcpRevision},
      ${item.runtimeMode},
      ${item.interactionMode},
      ${item.queuedAt},
      ${item.updatedAt},
      ${item.blockedCode},
      ${item.blockedReason}
    )
    ON CONFLICT (thread_id, item_id) DO UPDATE SET
      sort_order = excluded.sort_order,
      revision = excluded.revision,
      prompt_text = excluded.prompt_text,
      attachments_json = excluded.attachments_json,
      model_selection_json = excluded.model_selection_json,
      delivery_priority = excluded.delivery_priority,
      axiom_web_enabled = excluded.axiom_web_enabled,
      axiom_command_json = excluded.axiom_command_json,
      axiom_mcp_revision = excluded.axiom_mcp_revision,
      runtime_mode = excluded.runtime_mode,
      interaction_mode = excluded.interaction_mode,
      queued_at = excluded.queued_at,
      updated_at = excluded.updated_at,
      blocked_code = excluded.blocked_code,
      blocked_reason = excluded.blocked_reason
  `;
});

export const setFollowUpItemBlocked = Effect.fn("setFollowUpItemBlocked")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly itemId: FollowUpQueueItemId;
    readonly revision: number;
    readonly blockedCode: FollowUpQueueBlockedCode;
    readonly blockedReason: string;
    readonly updatedAt: string;
  },
) {
  yield* sql`
    UPDATE projection_thread_follow_ups
    SET
      revision = ${input.revision},
      blocked_code = ${input.blockedCode},
      blocked_reason = ${input.blockedReason},
      updated_at = ${input.updatedAt}
    WHERE thread_id = ${input.threadId} AND item_id = ${input.itemId}
  `;
});

export const deleteFollowUpItem = Effect.fn("deleteFollowUpItem")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  itemId: FollowUpQueueItemId,
) {
  yield* sql`
    DELETE FROM projection_thread_follow_ups
    WHERE thread_id = ${threadId} AND item_id = ${itemId}
  `;
});

export const clearThreadFollowUps = Effect.fn("clearThreadFollowUps")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  yield* sql`
    DELETE FROM projection_thread_follow_ups
    WHERE thread_id = ${threadId}
  `;
});

export const countThreadFollowUps = Effect.fn("countThreadFollowUps")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM projection_thread_follow_ups
    WHERE thread_id = ${threadId}
  `;
  return rows[0]?.count ?? 0;
});

export const setFollowUpQueuePaused = Effect.fn("setFollowUpQueuePaused")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  paused: boolean,
  updatedAt: string,
) {
  yield* sql`
    INSERT INTO projection_thread_follow_up_state (
      thread_id,
      paused,
      updated_at
    )
    VALUES (
      ${threadId},
      ${paused ? 1 : 0},
      ${updatedAt}
    )
    ON CONFLICT (thread_id) DO UPDATE SET
      paused = excluded.paused,
      updated_at = excluded.updated_at
  `;
});

export const clearBlockedStatesForFollowUps = Effect.fn("clearBlockedStatesForFollowUps")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly threadId: ThreadId;
      readonly itemId?: FollowUpQueueItemId | undefined;
      readonly resumedAt: string;
    },
  ) {
    yield* setFollowUpQueuePaused(sql, input.threadId, false, input.resumedAt);
    if (input.itemId !== undefined) {
      yield* sql`
      UPDATE projection_thread_follow_ups
      SET
        blocked_code = NULL,
        blocked_reason = NULL,
        updated_at = ${input.resumedAt}
      WHERE thread_id = ${input.threadId}
        AND item_id = ${input.itemId}
        AND (blocked_code IS NOT NULL OR blocked_reason IS NOT NULL)
    `;
      return;
    }

    yield* sql`
    UPDATE projection_thread_follow_ups
    SET
      blocked_code = NULL,
      blocked_reason = NULL,
      updated_at = ${input.resumedAt}
    WHERE thread_id = ${input.threadId}
      AND (blocked_code IS NOT NULL OR blocked_reason IS NOT NULL)
  `;
  },
);

export const deleteThreadFollowUpState = Effect.fn("deleteThreadFollowUpState")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  yield* sql`
    DELETE FROM projection_thread_follow_up_state
    WHERE thread_id = ${threadId}
  `;
});

export function collectAttachmentRelativePathsForAttachments(
  attachments: readonly ChatAttachment[],
): Set<string> {
  const relativePaths = new Set<string>();
  for (const attachment of attachments) {
    relativePaths.add(attachmentRelativePath(attachment));
    if (attachment.type === "file") {
      relativePaths.add(`${attachment.id}.metadata.json`);
    }
  }
  return relativePaths;
}

export function collectFollowUpAttachmentRelativePaths(
  items: readonly OrchestrationQueuedFollowUp[],
): Set<string> {
  const relativePaths = new Set<string>();
  for (const item of items) {
    for (const relPath of collectAttachmentRelativePathsForAttachments(item.attachments)) {
      relativePaths.add(relPath);
    }
  }
  return relativePaths;
}

function collectAttachmentIds(attachments: readonly ChatAttachment[]): Set<string> {
  const ids = new Set<string>();
  for (const attachment of attachments) {
    ids.add(attachment.id);
  }
  return ids;
}

/**
 * Remove attachment content commitments for queued attachments that are no
 * longer referenced by any transcript message or remaining follow-up item on
 * the same thread, and return their disk-relative paths for cleanup after tx
 * commit.
 */
export const pruneUnreferencedFollowUpAttachments = Effect.fn(
  "pruneUnreferencedFollowUpAttachments",
)(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  candidateAttachments: readonly ChatAttachment[],
) {
  if (candidateAttachments.length === 0) {
    return [] as string[];
  }

  const candidateById = new Map<string, ChatAttachment>();
  for (const attachment of candidateAttachments) {
    candidateById.set(attachment.id, attachment);
  }

  const referencedIds = new Set<string>();

  const messageRows = yield* sql<{ readonly attachments_json: string | null }>`
    SELECT attachments_json
    FROM projection_thread_messages
    WHERE thread_id = ${threadId} AND attachments_json IS NOT NULL
  `;
  for (const row of messageRows) {
    if (!row.attachments_json) continue;
    try {
      const parsed = decodeAttachmentsJson(row.attachments_json);
      for (const id of collectAttachmentIds(parsed)) {
        referencedIds.add(id);
      }
    } catch {
      // Malformed historical attachment payloads cannot release candidate paths.
    }
  }

  const followUpRows = yield* sql<{ readonly attachments_json: string }>`
    SELECT attachments_json
    FROM projection_thread_follow_ups
    WHERE thread_id = ${threadId}
  `;
  for (const row of followUpRows) {
    try {
      const parsed = decodeAttachmentsJson(row.attachments_json);
      for (const id of collectAttachmentIds(parsed)) {
        referencedIds.add(id);
      }
    } catch {
      // Fail closed if follow-up JSON is unreadable.
    }
  }

  const unreferencedIds: string[] = [];
  const relativePathsToDelete: string[] = [];
  for (const [attachmentId, attachment] of candidateById) {
    if (referencedIds.has(attachmentId)) continue;
    unreferencedIds.push(attachmentId);
    for (const relPath of collectAttachmentRelativePathsForAttachments([attachment])) {
      relativePathsToDelete.push(relPath);
    }
  }

  if (unreferencedIds.length > 0) {
    const idsJson = encodeStringArrayJson(unreferencedIds);
    yield* sql`
      DELETE FROM attachment_content_commitments
      WHERE thread_id = ${threadId}
        AND attachment_id IN (SELECT value FROM json_each(${idsJson}))
    `;
  }

  return relativePathsToDelete;
});

/**
 * Determine whether a thread currently has active provider/turn/control/steer
 * work that blocks starting a queued follow-up turn.
 */
export const isThreadBusyForFollowUpDispatch = Effect.fn("isThreadBusyForFollowUpDispatch")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    const [busy] = yield* sql<{ readonly busy: number }>`SELECT (
      EXISTS (SELECT 1 FROM scheduled_followup_runs r
        WHERE r.thread_id = ${threadId}
          AND r.state IN ('dispatching','running','unknown'))
      OR EXISTS (SELECT 1 FROM provider_conversation_rewinds rw
        WHERE rw.thread_id = ${threadId}
          AND rw.phase IN ('preparing','prepared','switching','committed'))
      OR EXISTS (SELECT 1 FROM projection_thread_goals g
        WHERE g.thread_id = ${threadId}
          AND g.status = 'active')
      OR EXISTS (SELECT 1 FROM orchestration_runtime_recovery_controls c
        WHERE c.thread_id = ${threadId}
          AND c.event_type = 'thread.checkpoint-revert-requested'
          AND NOT EXISTS (SELECT 1 FROM orchestration_runtime_recovery_controls rv
            WHERE rv.thread_id = c.thread_id
              AND rv.event_type = 'thread.reverted'
              AND rv.sequence > c.sequence)
          -- The retained activity tail and human-readable error text are
          -- never authority. Require this request's durable safe failure,
          -- without rewriting the control that also fences runtime recovery.
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_events request
            JOIN orchestration_events failure INDEXED BY idx_orch_events_command_id
              ON failure.command_id = ${CHECKPOINT_REVERT_SETTLED_PREFIX} || c.sequence || ':' || request.event_id
            WHERE request.sequence = c.sequence AND request.stream_id = c.thread_id
              AND request.aggregate_kind = 'thread' AND request.event_type = c.event_type
              AND failure.sequence > c.sequence AND failure.stream_id = c.thread_id
              AND failure.aggregate_kind = 'thread' AND failure.actor_kind = 'server'
              AND failure.event_type = 'thread.activity-appended'
              AND json_extract(failure.payload_json, '$.threadId') = c.thread_id
              AND json_extract(failure.payload_json, '$.activity.kind') = 'checkpoint.revert.failed'
              AND json_type(failure.payload_json, '$.activity.payload.requestSequence') = 'integer'
              AND json_extract(failure.payload_json, '$.activity.payload.requestSequence') = c.sequence
              AND json_extract(failure.payload_json, '$.activity.payload.outcome') IN ('unchanged','compensated')
          ))
      OR EXISTS (SELECT 1 FROM projection_thread_sessions session
        WHERE session.thread_id = ${threadId}
          AND (session.active_turn_id IS NOT NULL OR session.status IN ('starting','running'))
          AND NOT (session.status = 'running' AND EXISTS (
            SELECT 1 FROM projection_threads thread
            JOIN projection_turns terminal ON terminal.thread_id = thread.thread_id
              AND terminal.turn_id = thread.latest_turn_id
            WHERE thread.thread_id = session.thread_id
              AND terminal.turn_id = session.active_turn_id
              AND terminal.state IN ('completed','interrupted','error')
              AND terminal.completed_at IS NOT NULL
              AND terminal.completed_at >= session.updated_at)))
      OR EXISTS (SELECT 1 FROM projection_turns pending
        WHERE pending.thread_id = ${threadId} AND pending.turn_id IS NULL
          AND pending.state IN ('pending','running') AND pending.completed_at IS NULL)
      OR EXISTS (SELECT 1 FROM projection_threads thread
        WHERE thread.thread_id = ${threadId}
          AND (thread.pending_approval_count > 0 OR thread.pending_user_input_count > 0))
      OR EXISTS (SELECT 1 FROM projection_pending_approvals approval
        WHERE approval.thread_id = ${threadId} AND approval.status = 'pending')
      OR EXISTS (SELECT 1 FROM projection_threads thread
        JOIN projection_turns turn ON turn.thread_id = thread.thread_id
          AND turn.turn_id = thread.latest_turn_id
        LEFT JOIN projection_thread_sessions session ON session.thread_id = thread.thread_id
        WHERE thread.thread_id = ${threadId} AND turn.state IN ('pending','running')
          AND turn.completed_at IS NULL
          AND (session.status IS NULL OR session.status NOT IN ('stopped','interrupted','error')))
    ) AS busy`;

    const steerBarriers = yield* readAcceptedCodexSteerRecoveryBarriers(sql, [threadId]);
    return busy?.busy === 1 || steerBarriers.length > 0;
  },
);

/**
 * Determine whether a thread completion notification should be suppressed
 * because an immediately runnable follow-up prompt is queued (or was already
 * dispatched into a newer turn before this check ran).
 */
export const hasImmediateFollowUpForCompletion = Effect.fn("hasImmediateFollowUpForCompletion")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly threadId: ThreadId;
    readonly completedTurnId?: TurnId | null | undefined;
    readonly hasActiveEditHold?:
      | ((threadId: ThreadId, itemId: FollowUpQueueItemId) => Effect.Effect<boolean>)
      | undefined;
  }): Effect.fn.Return<boolean, never> {
    const headRows = yield* input.sql<{
      readonly itemId: string;
      readonly blockedCode: string | null;
      readonly paused: number;
    }>`
      SELECT
        f.item_id AS "itemId",
        f.blocked_code AS "blockedCode",
        COALESCE(s.paused, 0) AS "paused"
      FROM projection_thread_follow_ups f
      LEFT JOIN projection_thread_follow_up_state s ON s.thread_id = f.thread_id
      WHERE f.thread_id = ${input.threadId}
      ORDER BY f.sort_order ASC, f.queued_at ASC, f.item_id ASC
      LIMIT 1
    `.pipe(Effect.catch(() => Effect.succeed([] as const)));

    const head = headRows[0];
    if (head !== undefined && head.paused === 0 && head.blockedCode === null) {
      const held = input.hasActiveEditHold
        ? yield* input.hasActiveEditHold(input.threadId, FollowUpQueueItemId.make(head.itemId))
        : false;
      if (!held) {
        return true;
      }
    }

    const completedTurnId = input.completedTurnId ?? null;
    if (completedTurnId !== null) {
      const completedTurnRows = yield* input.sql<{ readonly rowId: number }>`
        SELECT row_id AS "rowId"
        FROM projection_turns
        WHERE thread_id = ${input.threadId} AND turn_id = ${completedTurnId}
        LIMIT 1
      `.pipe(Effect.catch(() => Effect.succeed([] as const)));
      const completedRow = completedTurnRows[0];

      if (completedRow !== undefined) {
        const newerTurnRows = yield* input.sql<{ readonly present: number }>`
          SELECT 1 AS "present"
          FROM projection_turns
          WHERE thread_id = ${input.threadId}
            AND row_id > ${completedRow.rowId}
            AND (
              (turn_id IS NULL AND state IN ('pending', 'running') AND completed_at IS NULL)
              OR (turn_id IS NOT NULL AND turn_id <> ${completedTurnId})
            )
          LIMIT 1
        `.pipe(Effect.catch(() => Effect.succeed([] as const)));
        if (newerTurnRows.length > 0) {
          return true;
        }
      }

      const sessionRows = yield* input.sql<{
        readonly status: string;
        readonly activeTurnId: string | null;
      }>`
        SELECT status, active_turn_id AS "activeTurnId"
        FROM projection_thread_sessions
        WHERE thread_id = ${input.threadId}
        LIMIT 1
      `.pipe(Effect.catch(() => Effect.succeed([] as const)));
      const session = sessionRows[0];
      if (
        session !== undefined &&
        ((session.status === "running" &&
          session.activeTurnId !== null &&
          session.activeTurnId !== completedTurnId) ||
          (session.status === "starting" && completedRow !== undefined))
      ) {
        return true;
      }
    }

    return false;
  },
);

/**
 * Determine whether a previously persisted completion notification has been
 * superseded by an immediately runnable queued follow-up or active/pending turn.
 */
export const hasActiveWorkOrImmediateFollowUp = Effect.fn("hasActiveWorkOrImmediateFollowUp")(
  function* (input: {
    readonly sql: SqlClient.SqlClient;
    readonly threadId: ThreadId;
    readonly hasActiveEditHold?:
      | ((threadId: ThreadId, itemId: FollowUpQueueItemId) => Effect.Effect<boolean>)
      | undefined;
  }): Effect.fn.Return<boolean, never> {
    if (
      yield* hasImmediateFollowUpForCompletion({
        sql: input.sql,
        threadId: input.threadId,
        hasActiveEditHold: input.hasActiveEditHold,
      })
    ) {
      return true;
    }

    const activeRows = yield* input.sql<{ readonly active: number }>`
      SELECT (
        EXISTS (
          SELECT 1 FROM projection_turns pending
          WHERE pending.thread_id = ${input.threadId}
            AND pending.turn_id IS NULL
            AND pending.state IN ('pending', 'running')
            AND pending.completed_at IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM projection_thread_sessions session
          WHERE session.thread_id = ${input.threadId}
            AND (session.active_turn_id IS NOT NULL OR session.status IN ('starting', 'running'))
            AND NOT (session.status = 'running' AND EXISTS (
              SELECT 1 FROM projection_threads thread
              JOIN projection_turns terminal ON terminal.thread_id = thread.thread_id
                AND terminal.turn_id = thread.latest_turn_id
              WHERE thread.thread_id = session.thread_id
                AND terminal.turn_id = session.active_turn_id
                AND terminal.state IN ('completed', 'interrupted', 'error')
                AND terminal.completed_at IS NOT NULL
                AND terminal.completed_at >= session.updated_at
            ))
        )
      ) AS "active"
    `.pipe(Effect.catch(() => Effect.succeed([] as const)));

    return activeRows[0]?.active === 1;
  },
);
