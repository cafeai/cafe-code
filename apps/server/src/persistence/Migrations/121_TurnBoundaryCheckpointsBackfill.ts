import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Backfill turn boundary metadata (`checkpoint_turn_count`, `checkpoint_ref`,
 * `checkpoint_status`) on settled `projection_turns` rows that previously had
 * none (for instance non-git projects and standalone chats).
 *
 * Keeps `claudeAgent` native `turnCount` invariants intact by skipping any Claude
 * thread whose persisted `resume_cursor_json.turnCount` diverges from
 * `baseCount + missingTurns.length`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const missingTurns = yield* sql<{
    readonly rowId: number;
    readonly threadId: string;
    readonly turnId: string;
    readonly state: string;
    readonly boundaryAt: string;
  }>`
    SELECT
      row_id AS "rowId",
      thread_id AS "threadId",
      turn_id AS "turnId",
      state,
      COALESCE(completed_at, started_at, requested_at) AS "boundaryAt"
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
    ORDER BY thread_id ASC, COALESCE(completed_at, started_at, requested_at) ASC, row_id ASC, turn_id ASC
  `;

  if (missingTurns.length === 0) {
    return;
  }

  const turnsByThread = new Map<string, Array<(typeof missingTurns)[number]>>();
  for (const row of missingTurns) {
    const list = turnsByThread.get(row.threadId);
    if (list) {
      list.push(row);
    } else {
      turnsByThread.set(row.threadId, [row]);
    }
  }

  for (const [threadId, threadMissingTurns] of turnsByThread) {
    const baseRows = yield* sql<{ readonly baseCount: number }>`
      SELECT COALESCE(MAX(checkpoint_turn_count), 0) AS "baseCount"
      FROM projection_turns
      WHERE thread_id = ${threadId}
        AND checkpoint_turn_count IS NOT NULL
    `;
    const baseCount = baseRows[0]?.baseCount ?? 0;

    const runtimeRows = yield* sql<{
      readonly providerName: string | null;
      readonly nativeTurnCount: number | null;
    }>`
      SELECT
        provider_name AS "providerName",
        json_extract(resume_cursor_json, '$.turnCount') AS "nativeTurnCount"
      FROM provider_session_runtime
      WHERE thread_id = ${threadId}
      LIMIT 1
    `;
    const runtime = runtimeRows[0];
    if (
      runtime?.providerName === "claudeAgent" &&
      typeof runtime.nativeTurnCount === "number" &&
      Number.isSafeInteger(runtime.nativeTurnCount) &&
      baseCount + threadMissingTurns.length !== runtime.nativeTurnCount
    ) {
      continue;
    }

    for (let index = 0; index < threadMissingTurns.length; index += 1) {
      const turn = threadMissingTurns[index]!;
      const turnCount = baseCount + index + 1;
      const checkpointRef = `turn:${threadId}:${turnCount}`;
      const checkpointStatus = turn.state === "error" ? "error" : "ready";
      yield* sql`
        UPDATE projection_turns
        SET
          checkpoint_turn_count = ${turnCount},
          checkpoint_ref = ${checkpointRef},
          checkpoint_status = ${checkpointStatus},
          checkpoint_files_json = '[]',
          checkpoint_completed_at = ${turn.boundaryAt}
        WHERE row_id = ${turn.rowId}
          AND checkpoint_turn_count IS NULL
      `;
    }
  }
});
