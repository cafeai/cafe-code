import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  applyTurnBoundaryCheckpointPlan,
  type TurnBoundaryRow,
} from "../turnBoundaryCheckpointOrdering.ts";

/**
 * Backfill turn boundary metadata (`checkpoint_turn_count`, `checkpoint_ref`,
 * `checkpoint_status`) on settled `projection_turns` rows that previously had
 * none (for instance non-git projects and standalone chats), preserving
 * chronological turn order across both existing numbered turns and newly
 * backfilled turns.
 *
 * Keeps `claudeAgent` native `turnCount` invariants intact by skipping any Claude
 * thread whose persisted `resume_cursor_json.turnCount` diverges from the
 * resulting max count or whose `forkMessageIds` contradict the assignment.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const affectedThreads = yield* sql<{ readonly threadId: string }>`
    SELECT DISTINCT thread_id AS "threadId"
    FROM projection_turns
    WHERE turn_id IS NOT NULL
      AND checkpoint_turn_count IS NULL
      AND state IN ('completed', 'error')
      -- Permanent deletion can precede projection cleanup. Those rows must
      -- stay untouched: even a metadata update would abort the whole upgrade.
      AND NOT EXISTS (
        SELECT 1 FROM hard_deleted_threads AS retired
        WHERE retired.thread_id = projection_turns.thread_id
      )
    ORDER BY thread_id ASC
  `;

  if (affectedThreads.length === 0) {
    return;
  }

  for (const { threadId } of affectedThreads) {
    const threadTurns = yield* sql<TurnBoundaryRow>`
      SELECT
        row_id AS "rowId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        state,
        requested_at AS "requestedAt",
        COALESCE(completed_at, started_at, requested_at) AS "boundaryAt",
        checkpoint_turn_count AS "checkpointTurnCount",
        checkpoint_ref AS "checkpointRef"
      FROM projection_turns
      WHERE thread_id = ${threadId}
        AND (
          checkpoint_turn_count IS NOT NULL
          OR (
            turn_id IS NOT NULL
            AND checkpoint_turn_count IS NULL
            AND state IN ('completed', 'error')
          )
        )
      ORDER BY requested_at ASC, row_id ASC, turn_id ASC
    `;

    yield* applyTurnBoundaryCheckpointPlan(sql, threadId, threadTurns);
  }
});
