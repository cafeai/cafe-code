import {
  EventId,
  NonNegativeInt,
  ProviderTurnConfiguration,
  ThreadId,
  TurnId,
  WORK_LOG_OPERATION_ID_MAX_LENGTH,
  WORK_LOG_PREVIEW_LABEL_MAX_LENGTH,
  WORK_LOG_PREVIEW_LIMIT,
  WorkLogPreviewItem,
  WorkLogRange,
  type WorkLogRangeSummary,
} from "@cafecode/contracts";
import { CLAUDE_STEER_PROCESSING_TASK_PREFIX } from "@cafecode/shared/providerWorkLog";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import type { Fragment } from "effect/unstable/sql/Statement";

const RangeRequest = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  workRange: WorkLogRange,
  excludeStartAck: Schema.Boolean,
});
const PageRequest = Schema.Struct({
  ...RangeRequest.fields,
  offset: NonNegativeInt,
  limit: NonNegativeInt,
  failedOnly: Schema.optional(Schema.Boolean),
});
const counts = { totalCount: NonNegativeInt, failedCount: NonNegativeInt };
const decodeConfiguration = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProviderTurnConfiguration),
);

// SQLite substr counts Unicode scalars. Bound the wire label in UTF-16 units
// too, without bisecting an astral character or admitting multiple lines.
function previewLabel(summary: string): string {
  const clean = summary.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").trim();
  const prefix = clean.slice(0, WORK_LOG_PREVIEW_LABEL_MAX_LENGTH);
  return prefix.replace(/[\uD800-\uDBFF]$/u, "").trim() || "Activity";
}

/**
 * Range counts, previews and full pages read the same logical history. The
 * caller owns a single read transaction for configuration and range selection,
 * including the subsequent exact-id hydration for an explicitly opened page.
 * This code only reads the local projection. Neither a native operation id nor
 * a renderer-supplied time interval can widen the thread/turn boundary.
 */
export function makeWorkLogRangeQuery(
  sql: SqlClient.SqlClient,
  expressions: {
    readonly historicalWorkLogActivityPredicate: Fragment;
    readonly itemId: Fragment;
    readonly toolId: Fragment;
    readonly taskToolId: Fragment;
  },
) {
  // A start ACK can land on the other side of a message boundary from the
  // accepted settings. Consult only the latest exact-turn configuration and
  // validate the same finite envelope as the renderer. A missing, malformed
  // or oversized legacy configuration leaves the original ACK eligible.
  const hasCodexConfiguration = (threadId: ThreadId, turnId: TurnId) =>
    sql<{ readonly configuration: string | null }>`
      SELECT CASE WHEN length(CAST(payload_json AS BLOB)) <= 32768 AND json_type(payload_json, '$.turnConfiguration') = 'object'
        THEN json_extract(payload_json, '$.turnConfiguration') END AS configuration
      FROM projection_thread_activities
      INDEXED BY idx_projection_thread_activities_thread_turn_kind_created_id
      WHERE thread_id = ${threadId} AND turn_id = ${turnId}
        AND kind = 'provider.turn.configuration'
      ORDER BY created_at DESC, activity_id DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) => {
        const decoded = decodeConfiguration(rows[0]?.configuration);
        return Option.isSome(decoded) && decoded.value.provider === "codex";
      }),
    );

  // Match readWorkLogOperationIdentity after its exact ECMAScript trim and
  // explicit-id precedence. SQLite's GLOB terminates at NUL, so test for NUL
  // separately. Only near-limit astral identifiers need a UTF-16 unit walk.
  // Invalid identifiers remain separate rows, never a shared "unknown" bucket.
  const maximum = WORK_LOG_OPERATION_ID_MAX_LENGTH;
  const validOperationId = sql`CASE
    WHEN native_id IS NULL OR length(native_id) NOT BETWEEN 1 AND ${maximum}
      OR native_id GLOB ('*[' || char(1) || '-' || char(31) || char(127) || '-' ||
        char(159) || char(1564,8206,8207,8234,8235,8236,8237,8238,8294,8295,8296,8297) || ']*')
      THEN NULL
    WHEN length(native_id) <= ${maximum / 2}
      OR native_id NOT GLOB ('*[' || char(65536) || '-' || char(1114111) || ']*')
      THEN native_id
    WHEN (WITH RECURSIVE units(position, total) AS (
      VALUES (0, 0)
      UNION ALL
      SELECT position + 1,
        total + CASE WHEN unicode(substr(native_id, position + 1, 1)) > 65535 THEN 2 ELSE 1 END
      FROM units WHERE position < length(native_id) AND total <= ${maximum}
    ) SELECT max(total) <= ${maximum} FROM units) THEN native_id
    END`;

  // Window partitions only carry ordering metadata and native identity.
  // In particular, never materialize an entire turn of command output in
  // temporary tables or transport it to the renderer to compute a count.
  const range = ({
    threadId,
    turnId,
    workRange,
    excludeStartAck,
    offset,
    limit,
    failedOnly,
  }: typeof PageRequest.Encoded) => {
    const { startAt, endAt } = workRange;
    // A single-sided time index could traverse every unrelated earlier or
    // later turn. Constrain open intervals by exact owner, and use the time
    // index for closed message intervals within long-running turns.
    const index =
      startAt === null || endAt === null
        ? sql`INDEXED BY idx_projection_thread_activities_thread_turn_order`
        : sql`INDEXED BY idx_projection_thread_activities_thread_created`;
    const candidate = sql`CASE
      WHEN kind = 'reasoning.summary' THEN ${expressions.itemId}
      WHEN kind IN ('tool.started','tool.updated','tool.completed') THEN ${expressions.toolId}
      WHEN kind IN ('task.started','task.progress','task.completed') THEN ${expressions.taskToolId}
      END`;
    const mcpToolName = sql`COALESCE(
      json_extract(payload_json, '$.data.toolName'),
      json_extract(payload_json, '$.data.tool'),
      json_extract(payload_json, '$.data.rawInput.tool_name'),
      ''
    )`;
    const mcpServer = sql`COALESCE(
      json_extract(payload_json, '$.data.item.server'),
      json_extract(payload_json, '$.data.item.namespace')
    )`;
    const safeExitCodeAt = (path: string) => sql`CASE
      WHEN json_type(payload_json, ${path}) IN ('integer','real')
        AND json_extract(payload_json, ${path}) BETWEEN -9007199254740991 AND 9007199254740991
        AND json_extract(payload_json, ${path}) = CAST(json_extract(payload_json, ${path}) AS INTEGER)
      THEN json_extract(payload_json, ${path}) END`;
    const commandExitCode = sql`COALESCE(
      ${safeExitCodeAt("$.exitCode")},
      ${safeExitCodeAt("$.exit_code")},
      ${safeExitCodeAt("$.data.exitCode")},
      ${safeExitCodeAt("$.data.exit_code")},
      ${safeExitCodeAt("$.data.item.exitCode")},
      ${safeExitCodeAt("$.data.item.exit_code")},
      ${safeExitCodeAt("$.data.item.result.exitCode")},
      ${safeExitCodeAt("$.data.item.result.exit_code")},
      ${safeExitCodeAt("$.data.rawOutput.exitCode")},
      ${safeExitCodeAt("$.data.rawOutput.exit_code")}
    )`;
    return sql`
      WITH candidates AS MATERIALIZED (
        SELECT activity_id, created_at, sequence, kind,
          CASE WHEN instr(${candidate},char(0)) = 0
            THEN substr(${candidate}, 1, ${maximum + 1}) END AS native_id,
          CASE WHEN tone = 'error' OR kind = 'runtime.error'
            OR json_extract(payload_json, '$.status') = 'failed'
            OR (kind = 'task.completed' AND json_extract(payload_json, '$.status') = 'stopped'
              AND ${expressions.taskToolId} != '')
            OR (json_extract(payload_json, '$.itemType') = 'command_execution'
              AND (
                json_extract(payload_json, '$.data.item.status') IN ('failed', 'declined')
                OR ${commandExitCode} != 0
              ))
            OR (json_extract(payload_json, '$.itemType') = 'file_change'
              AND json_extract(payload_json, '$.data.item.status') IN ('failed', 'declined'))
            OR (json_extract(payload_json, '$.itemType') IN ('mcp_tool_call', 'dynamic_tool_call')
              AND (
                json_extract(payload_json, '$.status') = 'declined'
                OR json_extract(payload_json, '$.data.item.status') IN ('failed', 'declined')
                OR json_type(payload_json, '$.data.item.result.isError') = 'true'
                OR json_type(payload_json, '$.data.item.error') = 'object'
                OR (json_type(payload_json, '$.data.item.error') = 'text'
                  AND length(json_extract(payload_json, '$.data.item.error')) > 0)
                OR (
                  (
                    ${mcpServer} = 'codex_apps'
                    OR COALESCE(${mcpServer}, '') GLOB 'codex_apps.*'
                    OR (
                      json_extract(payload_json, '$.data.item.server') IS NULL
                      AND json_extract(payload_json, '$.data.item.namespace') IS NULL
                      AND (
                        ${mcpToolName} GLOB 'codex_apps.*'
                        OR ${mcpToolName} GLOB 'codex_apps__*'
                        OR ${mcpToolName} GLOB 'mcp__codex_apps.*'
                        OR ${mcpToolName} GLOB 'mcp__codex_apps__*'
                      )
                    )
                  )
                  AND (
                    (json_type(payload_json, '$.data.item.result.structuredContent.content') = 'array'
                      AND json_type(payload_json, '$.data.item.result.structuredContent.isError') = 'true')
                    OR (json_type(payload_json, '$.data.item.result.structuredContent.error') = 'text'
                      AND json_type(payload_json, '$.data.item.result.structuredContent.error_code') = 'text'
                      AND json_extract(payload_json, '$.data.item.result.structuredContent.error_data.type') = 'mcp_tool_execution_error'
                      AND json_type(payload_json, '$.data.item.result.structuredContent.error_data.result.isError') = 'true')
                  )
                )
              ))
            THEN 1 ELSE 0 END AS failed
        FROM projection_thread_activities ${index}
        WHERE thread_id = ${threadId} AND turn_id = ${turnId}
          AND ${startAt === null ? sql`1` : sql`created_at >= ${startAt}`}
          AND ${endAt === null ? sql`1` : sql`created_at < ${endAt}`}
          AND kind != 'mcp.question.resolved'
          AND NOT (kind = 'task.progress' AND COALESCE(json_extract(payload_json, '$.taskId'), '')
            GLOB ${`${CLAUDE_STEER_PROCESSING_TASK_PREFIX}*`})
          AND ${
            excludeStartAck
              ? sql`NOT (kind = 'task.progress' AND COALESCE(json_extract(payload_json, '$.taskId'), '') = ${`codex-turn-start:${turnId}`})`
              : sql`1`
          }
          AND ${expressions.historicalWorkLogActivityPredicate}
      ), identified AS MATERIALIZED (
        SELECT activity_id, created_at, sequence, failed, kind,
          ${validOperationId} AS operation_id
        FROM candidates
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY CASE WHEN operation_id IS NULL THEN 'row:' || activity_id
            WHEN kind = 'reasoning.summary' THEN 'summary:' || operation_id
            ELSE 'tool:' || operation_id END
          ORDER BY created_at DESC, sequence DESC, activity_id DESC
        ) AS position FROM identified
      ), visible AS MATERIALIZED (
        SELECT activity_id, created_at, sequence, failed, kind, operation_id
        FROM ranked WHERE position = 1
      ), selection AS (
        SELECT * FROM visible
        WHERE ${failedOnly ? sql`failed = 1` : sql`1`}
        ORDER BY created_at DESC, sequence DESC, activity_id DESC
        LIMIT ${limit} OFFSET ${offset}
      ), totals AS (
        SELECT COUNT(*) AS "totalCount", COALESCE(SUM(failed),0) AS "failedCount" FROM visible
      )
    `;
  };

  const page = SqlSchema.findOne({
    Request: PageRequest,
    Result: Schema.Struct({
      ...counts,
      ids: Schema.fromJsonString(Schema.Array(EventId)),
    }),
    execute: (input) => sql`
      ${range(input)}
      SELECT totals.*, (SELECT json_group_array(activity_id) FROM selection) AS ids
      FROM totals
    `,
  });

  // Select the public label only after taking the newest six. Newly saved
  // diagnostic rows have safe summaries, but even a legacy diagnostic's
  // summary may contain private provider text. Always use fixed copy there.
  const preview = SqlSchema.findOne({
    Request: RangeRequest,
    Result: Schema.Struct({
      ...counts,
      items: Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            id: WorkLogPreviewItem.fields.id,
            kind: WorkLogPreviewItem.fields.kind,
            createdAt: WorkLogPreviewItem.fields.createdAt,
            failed: Schema.Literals([0, 1]),
            operationId: Schema.NullOr(Schema.String),
            label: Schema.String,
          }),
        ).check(Schema.isMaxLength(WORK_LOG_PREVIEW_LIMIT)),
      ),
    }),
    execute: (input) => sql`
      ${range({ ...input, offset: 0, limit: WORK_LOG_PREVIEW_LIMIT })}
      SELECT totals.*, (
        SELECT json_group_array(json_object(
          'id', activity_id, 'kind', kind, 'createdAt', created_at, 'failed', failed,
          'operationId', CASE WHEN kind = 'reasoning.summary' THEN operation_id END,
          'label', label
        ))
        FROM (
          SELECT s.*, CASE
            WHEN s.kind = 'runtime.error' THEN 'Provider error'
            WHEN s.kind = 'runtime.warning' THEN 'Provider warning'
            WHEN s.kind = 'provider.turn.start.failed' THEN 'Provider turn start failed'
            WHEN s.kind = 'approval.requested' THEN 'Approval requested'
            WHEN s.kind = 'approval.resolved' THEN 'Approval resolved'
            ELSE substr(a.summary, 1, ${WORK_LOG_PREVIEW_LABEL_MAX_LENGTH})
            END AS label
          FROM selection AS s
          CROSS JOIN projection_thread_activities AS a
          WHERE a.activity_id = s.activity_id
            AND a.thread_id = ${input.threadId} AND a.turn_id = ${input.turnId}
          ORDER BY s.created_at, s.sequence, s.activity_id
        )
      ) AS items FROM totals
    `,
  });

  const summary = (input: typeof RangeRequest.Type) =>
    preview(input).pipe(
      Effect.map(({ totalCount, failedCount, items }): WorkLogRangeSummary => ({
        turnId: input.turnId,
        workRange: input.workRange,
        totalCount,
        failedCount,
        preview: items.map(({ id, kind, createdAt, failed, label, operationId }) => ({
          id,
          kind,
          createdAt,
          failed: failed === 1,
          label: previewLabel(label),
          ...(operationId === null ? {} : { operationId }),
        })),
      })),
    );

  return { hasCodexConfiguration, page, summary };
}
