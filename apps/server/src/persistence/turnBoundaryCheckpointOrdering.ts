import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export interface TurnBoundaryRow {
  readonly rowId: number;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly state: string;
  readonly requestedAt: string;
  readonly boundaryAt: string;
  readonly checkpointTurnCount: number | null;
  readonly checkpointRef: string | null;
}

export interface TurnBoundaryAssignment {
  readonly turn: TurnBoundaryRow;
  readonly previousCount: number | null;
  readonly nextCount: number;
}

export interface TurnBoundaryCheckpointPlan {
  readonly assignments: ReadonlyArray<TurnBoundaryAssignment>;
  readonly updates: ReadonlyArray<TurnBoundaryAssignment>;
  readonly renumbersExisting: boolean;
  readonly maxAssignedCount: number;
}

/**
 * Deterministic chronological turn order matching `ProjectionTurns` and
 * turn-pointer reconciliation migrations (`requested_at ASC, row_id ASC, turn_id ASC`).
 * Uses binary codepoint comparison to agree with SQLite's default `BINARY` collation.
 */
export function compareTurnBoundaryChronology(
  left: Pick<TurnBoundaryRow, "requestedAt" | "rowId" | "turnId">,
  right: Pick<TurnBoundaryRow, "requestedAt" | "rowId" | "turnId">,
): number {
  if (left.requestedAt !== right.requestedAt) {
    return left.requestedAt < right.requestedAt ? -1 : 1;
  }
  if (left.rowId !== right.rowId) {
    return left.rowId - right.rowId;
  }
  const leftTurnId = left.turnId ?? "";
  const rightTurnId = right.turnId ?? "";
  if (leftTurnId !== rightTurnId) {
    return leftTurnId < rightTurnId ? -1 : 1;
  }
  return 0;
}

/**
 * Assigns strictly increasing `checkpoint_turn_count` values in chronological
 * order using the thread's existing sorted counts plus `max + 1 .. max + missing`
 * for unnumbered turns.
 *
 * - Leaves already-ordered threads untouched (`updates.length === 0`).
 * - Leaves existing numbers unchanged when every unnumbered turn comes after all
 *   existing numbered turns.
 * - Produces the exact same final numbers whether applied before backfill (121)
 *   or during post-backfill order repair (126).
 */
export function planTurnBoundaryCheckpointCounts(
  turns: ReadonlyArray<TurnBoundaryRow>,
): TurnBoundaryCheckpointPlan {
  const sorted = turns.toSorted(compareTurnBoundaryChronology);
  const existingCounts = sorted
    .flatMap((turn) => (turn.checkpointTurnCount === null ? [] : [turn.checkpointTurnCount]))
    .toSorted((left, right) => left - right);
  const missingCount = sorted.length - existingCounts.length;
  const maxExisting = existingCounts.length > 0 ? existingCounts[existingCounts.length - 1]! : 0;

  const assignedCounts: Array<number> = [...existingCounts];
  for (let index = 0; index < missingCount; index += 1) {
    assignedCounts.push(maxExisting + index + 1);
  }

  const assignments: Array<TurnBoundaryAssignment> = [];
  const updates: Array<TurnBoundaryAssignment> = [];
  let renumbersExisting = false;

  for (let index = 0; index < sorted.length; index += 1) {
    const turn = sorted[index]!;
    const nextCount = assignedCounts[index]!;
    const assignment: TurnBoundaryAssignment = {
      turn,
      previousCount: turn.checkpointTurnCount,
      nextCount,
    };
    assignments.push(assignment);
    if (assignment.previousCount !== nextCount) {
      updates.push(assignment);
      if (assignment.previousCount !== null) {
        renumbersExisting = true;
      }
    }
  }

  return {
    assignments,
    updates,
    renumbersExisting,
    maxAssignedCount: assignedCounts.length > 0 ? assignedCounts[assignedCounts.length - 1]! : 0,
  };
}

function hasContradictoryClaudeForkMessageIds(
  forkMessageIdsJson: string,
  assignments: ReadonlyArray<TurnBoundaryAssignment>,
  renumbersExisting: boolean,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(forkMessageIdsJson);
  } catch {
    return renumbersExisting;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return renumbersExisting;
  }
  const nextCountByTurnId = new Map<string, number>();
  for (const assignment of assignments) {
    if (assignment.turn.turnId !== null) {
      nextCountByTurnId.set(assignment.turn.turnId, assignment.nextCount);
    }
  }
  for (const entry of Object.values(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const { turnId, turnCount } = entry as {
      readonly turnId?: unknown;
      readonly turnCount?: unknown;
    };
    if (
      typeof turnId === "string" &&
      typeof turnCount === "number" &&
      Number.isSafeInteger(turnCount)
    ) {
      const planned = nextCountByTurnId.get(turnId);
      if (planned !== undefined && planned !== turnCount) {
        return true;
      }
    }
  }
  return false;
}

export const applyTurnBoundaryCheckpointPlan = (
  sql: SqlClient.SqlClient,
  threadId: string,
  turns: ReadonlyArray<TurnBoundaryRow>,
) =>
  Effect.gen(function* () {
    const plan = planTurnBoundaryCheckpointCounts(turns);
    if (plan.updates.length === 0) {
      return false;
    }

    // Never renumber or backfill while a provider conversation rewind
    // transaction is still unresolved for this thread.
    const activeRewinds = yield* sql<{ readonly active: number }>`
      SELECT 1 AS "active"
      FROM provider_conversation_rewinds
      WHERE thread_id = ${threadId}
        AND phase IN ('preparing', 'prepared', 'switching', 'committed')
      LIMIT 1
    `;
    if (activeRewinds.length > 0) {
      return false;
    }

    // If projection replay still has unapplied turn-boundary, revert, or fork
    // events for this thread, those events carry pre-migration turn numbers.
    if (plan.renumbersExisting) {
      const unappliedEvents = yield* sql<{ readonly pending: number }>`
        SELECT 1 AS "pending"
        FROM orchestration_events AS event
        WHERE event.aggregate_kind = 'thread'
          AND event.stream_id = ${threadId}
          AND event.event_type IN ('thread.turn-diff-completed', 'thread.reverted', 'thread.forked')
          AND event.sequence > COALESCE(
            (
              SELECT CASE
                WHEN COUNT(*) = 3 THEN MIN(last_applied_sequence)
                ELSE 0
              END
              FROM projection_state
              WHERE projector IN (
                'projection.thread-turns',
                'projection.checkpoints',
                'projection.threads'
              )
            ),
            0
          )
        LIMIT 1
      `;
      if (unappliedEvents.length > 0) {
        return false;
      }
    }

    const runtimeRows = yield* sql<{
      readonly providerName: string | null;
      readonly nativeTurnCount: number | null;
      readonly forkMessageIdsJson: string | null;
    }>`
      SELECT
        provider_name AS "providerName",
        json_extract(resume_cursor_json, '$.turnCount') AS "nativeTurnCount",
        json_extract(resume_cursor_json, '$.forkMessageIds') AS "forkMessageIdsJson"
      FROM provider_session_runtime
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    const runtime = runtimeRows[0];
    if (runtime?.providerName === "claudeAgent") {
      if (
        typeof runtime.nativeTurnCount === "number" &&
        Number.isSafeInteger(runtime.nativeTurnCount) &&
        plan.maxAssignedCount !== runtime.nativeTurnCount
      ) {
        return false;
      }
      if (
        typeof runtime.forkMessageIdsJson === "string" &&
        hasContradictoryClaudeForkMessageIds(
          runtime.forkMessageIdsJson,
          plan.assignments,
          plan.renumbersExisting,
        )
      ) {
        return false;
      }
    }

    // Pass 1: vacate existing numbers that are moving so UNIQUE(thread_id, checkpoint_turn_count)
    // cannot collide mid-swap.
    if (plan.renumbersExisting) {
      for (const update of plan.updates) {
        if (update.previousCount === null) {
          continue;
        }
        yield* sql`
          UPDATE projection_turns
          SET checkpoint_turn_count = NULL
          WHERE row_id = ${update.turn.rowId}
            AND thread_id = ${threadId}
            AND checkpoint_turn_count = ${update.previousCount}
        `;
      }
    }

    // Pass 2: write the final chronologically ordered numbers.
    for (const update of plan.updates) {
      if (update.previousCount === null) {
        const checkpointRef = `turn:${threadId}:${update.nextCount}`;
        const checkpointStatus = update.turn.state === "error" ? "error" : "ready";
        yield* sql`
          UPDATE projection_turns
          SET
            checkpoint_turn_count = ${update.nextCount},
            checkpoint_ref = ${checkpointRef},
            checkpoint_status = ${checkpointStatus},
            checkpoint_files_json = '[]',
            checkpoint_completed_at = ${update.turn.boundaryAt}
          WHERE row_id = ${update.turn.rowId}
            AND thread_id = ${threadId}
            AND checkpoint_turn_count IS NULL
        `;
      } else {
        const previousLabel = `turn:${threadId}:${update.previousCount}`;
        const nextRef =
          update.turn.checkpointRef === null || update.turn.checkpointRef === previousLabel
            ? `turn:${threadId}:${update.nextCount}`
            : update.turn.checkpointRef;
        yield* sql`
          UPDATE projection_turns
          SET
            checkpoint_turn_count = ${update.nextCount},
            checkpoint_ref = ${nextRef}
          WHERE row_id = ${update.turn.rowId}
            AND thread_id = ${threadId}
            AND checkpoint_turn_count IS NULL
        `;
      }
    }

    // Keep workspace project-move fences aligned when fenced or retired turns
    // receive higher checkpoint_turn_count values.
    const fenceRows = yield* sql<{ readonly invalidThroughTurnCount: number }>`
      SELECT invalid_through_turn_count AS "invalidThroughTurnCount"
      FROM thread_checkpoint_workspace_fences
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    const fence = fenceRows[0];
    if (fence) {
      const retiredRows = yield* sql<{ readonly turnId: string }>`
        SELECT turn_id AS "turnId"
        FROM thread_checkpoint_retired_turns
        WHERE thread_id = ${threadId}
      `;
      const retiredTurnIds = new Set(retiredRows.map((row) => row.turnId));
      let nextFence = fence.invalidThroughTurnCount;
      for (const assignment of plan.assignments) {
        const wasFencedByCount =
          assignment.previousCount !== null &&
          assignment.previousCount <= fence.invalidThroughTurnCount;
        const wasRetired =
          assignment.turn.turnId !== null && retiredTurnIds.has(assignment.turn.turnId);
        if (wasFencedByCount || wasRetired) {
          nextFence = Math.max(nextFence, assignment.nextCount);
        }
      }
      if (nextFence > fence.invalidThroughTurnCount) {
        yield* sql`
          UPDATE thread_checkpoint_workspace_fences
          SET invalid_through_turn_count = ${nextFence}
          WHERE thread_id = ${threadId}
        `;
      }
    }

    return true;
  });
