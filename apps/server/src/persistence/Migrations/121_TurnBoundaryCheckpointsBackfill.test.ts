import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect(
  "backfills non-git/standalone turn boundaries while skipping misaligned Claude zero-turn failure threads",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });

      const now = "2026-12-08T00:00:00.000Z";
      const seedThread = (threadId: string) => sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json,
          runtime_mode, interaction_mode, branch, worktree_path,
          latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          ${threadId}, NULL, ${threadId}, '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access', 'default', NULL, NULL,
          NULL, ${now}, ${now}, NULL, NULL
        )
      `;

      // 1. Standalone thread with existing turn 1 + two missing settled turns -> 2, 3.
      yield* seedThread("thread-standalone");
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-standalone', 't-1', NULL, 'a-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            1, 'turn:thread-standalone:1', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-standalone', 't-2', NULL, 'a-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            NULL, NULL, NULL, '[]', NULL),
          ('thread-standalone', 't-3', NULL, 'a-3', 'error',
            '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z', NULL,
            NULL, NULL, NULL, '[]', NULL)
      `;

      // 2. Claude non-git thread whose settled turns match resume_cursor_json.turnCount=2 -> 1, 2.
      yield* seedThread("thread-claude-match");
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode,
          status, last_seen_at, resume_cursor_json, runtime_payload_json
        ) VALUES (
          'thread-claude-match', 'claudeAgent', 'claudeAgent', 'claudeAgent', 'full-access',
          'stopped', ${now}, '{"resume":"71000000-0000-4000-8000-000000000001","turnCount":2}', '{}'
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-claude-match', 'c-1', NULL, 'ca-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            NULL, NULL, NULL, '[]', NULL),
          ('thread-claude-match', 'c-2', NULL, 'ca-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            NULL, NULL, NULL, '[]', NULL)
      `;

      // 3. Claude thread with zero-turn failure -> missing error turn diverges from turnCount=1 -> skipped.
      yield* seedThread("thread-claude-mismatch");
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode,
          status, last_seen_at, resume_cursor_json, runtime_payload_json
        ) VALUES (
          'thread-claude-mismatch', 'claudeAgent', 'claudeAgent', 'claudeAgent', 'full-access',
          'stopped', ${now}, '{"resume":"71000000-0000-4000-8000-000000000002","turnCount":1}', '{}'
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-claude-mismatch', 'cm-1', NULL, 'cma-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            1, 'turn:thread-claude-mismatch:1', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-claude-mismatch', 'cm-zero-fail', NULL, 'cma-2', 'error',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            NULL, NULL, NULL, '[]', NULL)
      `;

      expect(yield* runMigrations({ toMigrationInclusive: 121 })).toEqual([
        [121, "TurnBoundaryCheckpointsBackfill"],
      ]);

      const rows = yield* sql<{
        readonly threadId: string;
        readonly turnId: string;
        readonly checkpointTurnCount: number | null;
        readonly checkpointRef: string | null;
        readonly checkpointStatus: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "checkpointStatus"
        FROM projection_turns
        ORDER BY thread_id ASC, row_id ASC
      `;

      expect(rows).toEqual([
        {
          threadId: "thread-claude-match",
          turnId: "c-1",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-claude-match:1",
          checkpointStatus: "ready",
        },
        {
          threadId: "thread-claude-match",
          turnId: "c-2",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-claude-match:2",
          checkpointStatus: "ready",
        },
        {
          threadId: "thread-claude-mismatch",
          turnId: "cm-1",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-claude-mismatch:1",
          checkpointStatus: "ready",
        },
        {
          threadId: "thread-claude-mismatch",
          turnId: "cm-zero-fail",
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
        },
        {
          threadId: "thread-standalone",
          turnId: "t-1",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-standalone:1",
          checkpointStatus: "ready",
        },
        {
          threadId: "thread-standalone",
          turnId: "t-2",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-standalone:2",
          checkpointStatus: "ready",
        },
        {
          threadId: "thread-standalone",
          turnId: "t-3",
          checkpointTurnCount: 3,
          checkpointRef: "turn:thread-standalone:3",
          checkpointStatus: "error",
        },
      ]);

      // Idempotent re-run.
      expect(yield* runMigrations({ toMigrationInclusive: 121 })).toEqual([]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "skips permanently retired chats with residual turn rows without blocking other upgrades",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });

      // A deletion can durably retire a chat before all its projections have
      // been removed. Reproduce that ordering with the real write guards active.
      const at = "2026-12-14T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_turns
          (thread_id, turn_id, state, requested_at, checkpoint_files_json)
        VALUES ('retired','same-turn','completed',${at},'[]'),
               ('retired','failed-turn','error',${at},'[]'),
               ('surviving','same-turn','completed',${at},'[]')
      `;
      yield* sql`INSERT INTO hard_deleted_threads(thread_id, deleted_at) VALUES ('retired', ${at})`;

      expect(yield* runMigrations({ toMigrationInclusive: 121 })).toEqual([
        [121, "TurnBoundaryCheckpointsBackfill"],
      ]);
      expect(
        yield* sql`
          SELECT thread_id, checkpoint_turn_count, checkpoint_ref
          FROM projection_turns ORDER BY row_id
        `,
      ).toEqual([
        { thread_id: "retired", checkpoint_turn_count: null, checkpoint_ref: null },
        { thread_id: "retired", checkpoint_turn_count: null, checkpoint_ref: null },
        { thread_id: "surviving", checkpoint_turn_count: 1, checkpoint_ref: "turn:surviving:1" },
      ]);
      // A migration must not make a retired chat writable to finish the upgrade.
      const blocked = yield* Effect.exit(sql`
        UPDATE projection_turns SET checkpoint_turn_count = 2
        WHERE thread_id = 'retired' AND turn_id = 'same-turn'
      `);
      expect(blocked._tag).toBe("Failure");
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "numbers earlier unnumbered turns before an existing numbered turn in chronological order",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });

      const now = "2026-12-08T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json,
          runtime_mode, interaction_mode, branch, worktree_path,
          latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          'thread-early-unnumbered', NULL, 'thread-early-unnumbered',
          '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access', 'default', NULL, NULL,
          't-3', ${now}, ${now}, NULL, NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-early-unnumbered', 't-1', NULL, 'a-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            NULL, NULL, NULL, '[]', NULL),
          ('thread-early-unnumbered', 't-2', NULL, 'a-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            NULL, NULL, NULL, '[]', NULL),
          ('thread-early-unnumbered', 't-3', NULL, 'a-3', 'completed',
            '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:06.000Z',
            1, 'turn:thread-early-unnumbered:1', 'ready', '[]', '2026-12-08T00:00:06.000Z')
      `;

      expect(yield* runMigrations({ toMigrationInclusive: 121 })).toEqual([
        [121, "TurnBoundaryCheckpointsBackfill"],
      ]);

      const rows = yield* sql<{
        readonly turnId: string;
        readonly checkpointTurnCount: number | null;
        readonly checkpointRef: string | null;
      }>`
        SELECT
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef"
        FROM projection_turns
        WHERE thread_id = 'thread-early-unnumbered'
        ORDER BY checkpoint_turn_count ASC
      `;

      expect(rows).toEqual([
        {
          turnId: "t-1",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-early-unnumbered:1",
        },
        {
          turnId: "t-2",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-early-unnumbered:2",
        },
        {
          turnId: "t-3",
          checkpointTurnCount: 3,
          checkpointRef: "turn:thread-early-unnumbered:3",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "uses deterministic row_id tie-breaking and leaves early turns unnumbered when Claude native metadata contradicts renumbering",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });

      const at = "2026-12-08T00:00:01.000Z";
      // 1. Same requested_at across two unnumbered turns and a later numbered turn:
      // deterministic tie-break orders by row_id ASC (insertion order).
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-tie', 'z-first', NULL, 'a-1', 'completed',
            ${at}, ${at}, '2026-12-08T00:00:05.000Z',
            NULL, NULL, NULL, '[]', NULL),
          ('thread-tie', 'a-second', NULL, 'a-2', 'completed',
            ${at}, ${at}, '2026-12-08T00:00:02.000Z',
            NULL, NULL, NULL, '[]', NULL),
          ('thread-tie', 'm-third', NULL, 'a-3', 'completed',
            ${at}, ${at}, '2026-12-08T00:00:03.000Z',
            1, 'turn:thread-tie:1', 'ready', '[]', '2026-12-08T00:00:03.000Z')
      `;

      // 2. Claude thread whose forkMessageIds binds t-2 to native turnCount=1 ->
      // renumbering t-2 to 2 would contradict Claude's native fork table, so t-1 stays NULL.
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode,
          status, last_seen_at, resume_cursor_json, runtime_payload_json
        ) VALUES (
          'thread-claude-fork-conflict', 'claudeAgent', 'claudeAgent', 'claudeAgent', 'full-access',
          'stopped', ${at},
          '{"resume":"71000000-0000-4000-8000-000000000030","turnCount":2,"forkMessageIds":{"a-2":{"nativeId":"71000000-0000-4000-8000-000000000031","turnId":"t-2","turnCount":1}}}',
          '{}'
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-claude-fork-conflict', 't-1', NULL, 'a-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            NULL, NULL, NULL, '[]', NULL),
          ('thread-claude-fork-conflict', 't-2', NULL, 'a-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            1, 'turn:thread-claude-fork-conflict:1', 'ready', '[]', '2026-12-08T00:00:04.000Z')
      `;

      expect(yield* runMigrations({ toMigrationInclusive: 121 })).toEqual([
        [121, "TurnBoundaryCheckpointsBackfill"],
      ]);

      expect(
        yield* sql`
          SELECT turn_id AS "turnId", checkpoint_turn_count AS "checkpointTurnCount"
          FROM projection_turns
          WHERE thread_id = 'thread-tie'
          ORDER BY checkpoint_turn_count ASC
        `,
      ).toEqual([
        { turnId: "z-first", checkpointTurnCount: 1 },
        { turnId: "a-second", checkpointTurnCount: 2 },
        { turnId: "m-third", checkpointTurnCount: 3 },
      ]);

      expect(
        yield* sql`
          SELECT turn_id AS "turnId", checkpoint_turn_count AS "checkpointTurnCount"
          FROM projection_turns
          WHERE thread_id = 'thread-claude-fork-conflict'
          ORDER BY row_id ASC
        `,
      ).toEqual([
        { turnId: "t-1", checkpointTurnCount: null },
        { turnId: "t-2", checkpointTurnCount: 1 },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
