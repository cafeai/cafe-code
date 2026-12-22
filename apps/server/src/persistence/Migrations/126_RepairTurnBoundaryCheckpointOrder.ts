import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  applyTurnBoundaryCheckpointPlan,
  type TurnBoundaryRow,
} from "../turnBoundaryCheckpointOrdering.ts";

/**
 * Repair `projection_turns.checkpoint_turn_count` ordering on databases that
 * ran the original v0.2.16 Migration 121, which numbered earlier unnumbered
 * turns starting after a thread's existing `MAX(checkpoint_turn_count)` and
 * inverted chronological turn order.
 *
 * Only threads whose numbered turns violate chronological order
 * (`requested_at ASC, row_id ASC, turn_id ASC`) are inspected and repaired;
 * already-ordered threads and permanently deleted threads are untouched.
 */
export const repairTurnBoundaryCheckpointOrder = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const affectedThreads = yield* sql<{ readonly threadId: string }>`
    WITH ordered_turns AS (
      SELECT
        thread_id,
        checkpoint_turn_count,
        LAG(checkpoint_turn_count) OVER (
          PARTITION BY thread_id
          ORDER BY requested_at ASC, row_id ASC, turn_id ASC
        ) AS prev_checkpoint_turn_count
      FROM projection_turns
      WHERE checkpoint_turn_count IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM hard_deleted_threads AS retired
          WHERE retired.thread_id = projection_turns.thread_id
        )
    )
    SELECT DISTINCT thread_id AS "threadId"
    FROM ordered_turns
    WHERE prev_checkpoint_turn_count IS NOT NULL
      AND checkpoint_turn_count <= prev_checkpoint_turn_count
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
        AND checkpoint_turn_count IS NOT NULL
      ORDER BY requested_at ASC, row_id ASC, turn_id ASC
    `;

    yield* applyTurnBoundaryCheckpointPlan(sql, threadId, threadTurns);
  }
});

export default repairTurnBoundaryCheckpointOrder;
