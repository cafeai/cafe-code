import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

describe("Legacy projection repair and backfill migrations (024-051)", () => {
  it.effect("024: backfills thread shell summary fields and clears stale projected approvals", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 23 });

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'approval-required',
          'plan',
          NULL,
          NULL,
          'turn-1',
          '2026-02-24T00:00:00.000Z',
          '2026-02-24T00:00:00.000Z',
          NULL,
          NULL,
          0,
          0,
          0,
          NULL
        )
      `;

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
        VALUES (
          'message-user-1',
          'thread-1',
          'turn-1',
          'user',
          'Need help',
          NULL,
          0,
          '2026-02-24T00:01:00.000Z',
          '2026-02-24T00:01:00.000Z'
        )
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
        VALUES
          (
            'activity-approval-requested',
            'thread-1',
            'turn-1',
            'approval',
            'approval.requested',
            'Command approval requested',
            '{"requestId":"approval-1","requestKind":"command"}',
            NULL,
            '2026-02-24T00:02:00.000Z'
          ),
          (
            'activity-approval-stale',
            'thread-1',
            'turn-1',
            'error',
            'provider.approval.respond.failed',
            'Provider approval response failed',
            '{"requestId":"approval-1","detail":"Unknown pending permission request: approval-1"}',
            NULL,
            '2026-02-24T00:03:00.000Z'
          ),
          (
            'activity-user-input-requested',
            'thread-1',
            'turn-1',
            'info',
            'user-input.requested',
            'User input requested',
            '{"requestId":"input-1","questions":[{"id":"area","header":"Area","question":"Which repo area should I inspect next?","options":[{"label":"Server","description":"Server orchestration."}]}]}',
            NULL,
            '2026-02-24T00:04:00.000Z'
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_proposed_plans (
          plan_id,
          thread_id,
          turn_id,
          plan_markdown,
          implemented_at,
          implementation_thread_id,
          created_at,
          updated_at
        )
        VALUES (
          'plan-1',
          'thread-1',
          'turn-1',
          '# Do the thing',
          NULL,
          NULL,
          '2026-02-24T00:05:00.000Z',
          '2026-02-24T00:05:00.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_pending_approvals (
          request_id,
          thread_id,
          turn_id,
          status,
          decision,
          created_at,
          resolved_at
        )
        VALUES (
          'approval-1',
          'thread-1',
          'turn-1',
          'pending',
          NULL,
          '2026-02-24T00:02:00.000Z',
          NULL
        )
      `;

      yield* runMigrations({ toMigrationInclusive: 24 });

      const threadRows = yield* sql<{
        readonly latestUserMessageAt: string | null;
        readonly pendingApprovalCount: number;
        readonly pendingUserInputCount: number;
        readonly hasActionableProposedPlan: number;
      }>`
        SELECT
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan"
        FROM projection_threads
        WHERE thread_id = 'thread-1'
      `;
      assert.deepStrictEqual(threadRows, [
        {
          latestUserMessageAt: "2026-02-24T00:01:00.000Z",
          pendingApprovalCount: 0,
          pendingUserInputCount: 1,
          hasActionableProposedPlan: 1,
        },
      ]);

      const approvalRows = yield* sql<{
        readonly status: string;
        readonly resolvedAt: string | null;
      }>`
        SELECT
          status,
          resolved_at AS "resolvedAt"
        FROM projection_pending_approvals
        WHERE request_id = 'approval-1'
      `;
      assert.deepStrictEqual(approvalRows, [
        {
          status: "resolved",
          resolvedAt: "2026-02-24T00:03:00.000Z",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("025: removes pending-approval rows that do not come from approval requests", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 24 });

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          deleted_at
        )
        VALUES
          (
            'thread-valid',
            'project-1',
            'Valid thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'approval-required',
            'default',
            NULL,
            NULL,
            'turn-valid',
            '2026-04-13T00:00:00.000Z',
            '2026-04-13T00:00:00.000Z',
            NULL,
            NULL,
            2,
            0,
            0,
            NULL
          ),
          (
            'thread-invalid',
            'project-1',
            'Invalid thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'approval-required',
            'default',
            NULL,
            NULL,
            'turn-invalid',
            '2026-04-13T00:00:00.000Z',
            '2026-04-13T00:00:00.000Z',
            NULL,
            NULL,
            1,
            0,
            0,
            NULL
          )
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
        VALUES
          (
            'activity-approval-requested',
            'thread-valid',
            'turn-valid',
            'approval',
            'approval.requested',
            'Command approval requested',
            '{"requestId":"approval-valid","requestKind":"command"}',
            NULL,
            '2026-04-13T00:01:00.000Z'
          ),
          (
            'activity-user-input-requested',
            'thread-invalid',
            'turn-invalid',
            'info',
            'user-input.requested',
            'User input requested',
            '{"requestId":"input-invalid","questions":[{"id":"scope","header":"Scope","question":"What should I inspect?","options":[{"label":"Server","description":"Inspect server code."}]}]}',
            NULL,
            '2026-04-13T00:02:00.000Z'
          )
      `;

      yield* sql`
        INSERT INTO projection_pending_approvals (
          request_id,
          thread_id,
          turn_id,
          status,
          decision,
          created_at,
          resolved_at
        )
        VALUES
          (
            'approval-valid',
            'thread-valid',
            'turn-valid',
            'pending',
            NULL,
            '2026-04-13T00:01:00.000Z',
            NULL
          ),
          (
            'input-invalid',
            'thread-invalid',
            'turn-invalid',
            'pending',
            NULL,
            '2026-04-13T00:02:00.000Z',
            NULL
          ),
          (
            'input-invalid-resolved',
            'thread-valid',
            'turn-valid',
            'resolved',
            NULL,
            '2026-04-13T00:03:00.000Z',
            '2026-04-13T00:04:00.000Z'
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 25 });

      const approvalRows = yield* sql<{
        readonly requestId: string;
        readonly status: string;
      }>`
        SELECT
          request_id AS "requestId",
          status
        FROM projection_pending_approvals
        ORDER BY request_id ASC
      `;
      assert.deepStrictEqual(approvalRows, [
        {
          requestId: "approval-valid",
          status: "pending",
        },
      ]);

      const threadCounts = yield* sql<{
        readonly threadId: string;
        readonly pendingApprovalCount: number;
      }>`
        SELECT
          thread_id AS "threadId",
          pending_approval_count AS "pendingApprovalCount"
        FROM projection_threads
        ORDER BY thread_id ASC
      `;
      assert.deepStrictEqual(threadCounts, [
        {
          threadId: "thread-invalid",
          pendingApprovalCount: 0,
        },
        {
          threadId: "thread-valid",
          pendingApprovalCount: 1,
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("027/028: continues when provider_session_runtime was partially migrated", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 26 });
      yield* sql`
        ALTER TABLE provider_session_runtime
        ADD COLUMN provider_instance_id TEXT
      `;

      yield* runMigrations({ toMigrationInclusive: 28 });

      const migrations = yield* sql<{
        readonly migration_id: number;
        readonly name: string;
      }>`
        SELECT migration_id, name
        FROM effect_sql_migrations
        WHERE migration_id IN (27, 28)
        ORDER BY migration_id
      `;
      assert.deepStrictEqual(migrations, [
        {
          migration_id: 27,
          name: "ProviderSessionRuntimeInstanceId",
        },
        {
          migration_id: 28,
          name: "ProjectionThreadSessionInstanceId",
        },
      ]);

      const providerSessionColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(provider_session_runtime)
      `;
      assert.ok(providerSessionColumns.some((column) => column.name === "provider_instance_id"));

      const projectionThreadSessionColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(projection_thread_sessions)
      `;
      assert.ok(
        projectionThreadSessionColumns.some((column) => column.name === "provider_instance_id"),
      );

      const providerSessionIndexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(provider_session_runtime)
      `;
      assert.ok(
        providerSessionIndexes.some(
          (index) => index.name === "idx_provider_session_runtime_instance",
        ),
      );

      const projectionThreadSessionIndexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(projection_thread_sessions)
      `;
      assert.ok(
        projectionThreadSessionIndexes.some(
          (index) => index.name === "idx_projection_thread_sessions_instance",
        ),
      );
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("035: restores active-turn session invariants", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 34 });

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-ready-running',
            'turn-running',
            NULL,
            NULL,
            'running',
            '2026-04-06T00:00:00.000Z',
            '2026-04-06T00:00:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-running-completed',
            'turn-completed',
            NULL,
            NULL,
            'completed',
            '2026-04-06T00:01:00.000Z',
            '2026-04-06T00:01:01.000Z',
            '2026-04-06T00:01:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-running-interrupted',
            'turn-interrupted',
            NULL,
            NULL,
            'interrupted',
            '2026-04-06T00:02:00.000Z',
            '2026-04-06T00:02:01.000Z',
            '2026-04-06T00:02:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_instance_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-ready-running',
            'ready',
            'codex',
            'codex',
            'full-access',
            'turn-running',
            NULL,
            '2026-04-06T00:00:00.500Z'
          ),
          (
            'thread-running-completed',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-completed',
            NULL,
            '2026-04-06T00:01:01.500Z'
          ),
          (
            'thread-running-interrupted',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-interrupted',
            NULL,
            '2026-04-06T00:02:01.500Z'
          ),
          (
            'thread-ready-missing',
            'ready',
            'codex',
            'codex',
            'full-access',
            'turn-missing',
            NULL,
            '2026-04-06T00:03:00.000Z'
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 35 });

      const rows = yield* sql<{
        readonly threadId: string;
        readonly status: string;
        readonly activeTurnId: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          status,
          active_turn_id AS "activeTurnId"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `;

      assert.deepStrictEqual(rows, [
        {
          threadId: "thread-ready-missing",
          status: "ready",
          activeTurnId: null,
        },
        {
          threadId: "thread-ready-running",
          status: "running",
          activeTurnId: "turn-running",
        },
        {
          threadId: "thread-running-completed",
          status: "ready",
          activeTurnId: null,
        },
        {
          threadId: "thread-running-interrupted",
          status: "interrupted",
          activeTurnId: null,
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("037: moves non-running completed latest turns after their last same-turn event", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 36 });

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          latest_turn_id,
          created_at,
          updated_at
        )
        VALUES
          (
            'thread-ready-late-events',
            'project',
            'Ready late events',
            '{"provider":"codex","model":"gpt-5"}',
            'turn-ready',
            '2026-04-06T00:00:00.000Z',
            '2026-04-06T00:00:02.000Z'
          ),
          (
            'thread-running-late-events',
            'project',
            'Running late events',
            '{"provider":"codex","model":"gpt-5"}',
            'turn-running',
            '2026-04-06T00:10:00.000Z',
            '2026-04-06T00:10:02.000Z'
          ),
          (
            'thread-old-turn-late-events',
            'project',
            'Old turn late events',
            '{"provider":"codex","model":"gpt-5"}',
            'turn-latest',
            '2026-04-06T00:20:00.000Z',
            '2026-04-06T00:20:02.000Z'
          )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-ready-late-events',
            'turn-ready',
            NULL,
            NULL,
            'completed',
            '2026-04-06T00:00:00.000Z',
            '2026-04-06T00:00:01.000Z',
            '2026-04-06T00:00:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-running-late-events',
            'turn-running',
            NULL,
            NULL,
            'completed',
            '2026-04-06T00:10:00.000Z',
            '2026-04-06T00:10:01.000Z',
            '2026-04-06T00:10:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-old-turn-late-events',
            'turn-old',
            NULL,
            NULL,
            'completed',
            '2026-04-06T00:20:00.000Z',
            '2026-04-06T00:20:01.000Z',
            '2026-04-06T00:20:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-old-turn-late-events',
            'turn-latest',
            NULL,
            NULL,
            'completed',
            '2026-04-06T00:21:00.000Z',
            '2026-04-06T00:21:01.000Z',
            '2026-04-06T00:21:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_instance_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-ready-late-events',
            'ready',
            'codex',
            'codex',
            'full-access',
            NULL,
            NULL,
            '2026-04-06T00:00:02.500Z'
          ),
          (
            'thread-running-late-events',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-running',
            NULL,
            '2026-04-06T00:10:02.500Z'
          ),
          (
            'thread-old-turn-late-events',
            'ready',
            'codex',
            'codex',
            'full-access',
            NULL,
            NULL,
            '2026-04-06T00:21:02.500Z'
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES
          (
            'message-ready',
            'thread-ready-late-events',
            'turn-ready',
            'assistant',
            'late message',
            0,
            '2026-04-06T00:00:03.000Z',
            '2026-04-06T00:00:03.000Z'
          )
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
          created_at
        )
        VALUES
          (
            'activity-ready',
            'thread-ready-late-events',
            'turn-ready',
            'tool',
            'tool.completed',
            'late activity',
            '{}',
            '2026-04-06T00:00:04.000Z'
          ),
          (
            'activity-running',
            'thread-running-late-events',
            'turn-running',
            'tool',
            'tool.completed',
            'late running activity',
            '{}',
            '2026-04-06T00:10:04.000Z'
          ),
          (
            'activity-old',
            'thread-old-turn-late-events',
            'turn-old',
            'tool',
            'tool.completed',
            'late old activity',
            '{}',
            '2026-04-06T00:20:04.000Z'
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 37 });

      const turns = yield* sql<{
        readonly threadId: string;
        readonly turnId: string;
        readonly completedAt: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          completed_at AS "completedAt"
        FROM projection_turns
        ORDER BY thread_id ASC, turn_id ASC
      `;

      assert.deepStrictEqual(turns, [
        {
          threadId: "thread-old-turn-late-events",
          turnId: "turn-latest",
          completedAt: "2026-04-06T00:21:02.000Z",
        },
        {
          threadId: "thread-old-turn-late-events",
          turnId: "turn-old",
          completedAt: "2026-04-06T00:20:02.000Z",
        },
        {
          threadId: "thread-ready-late-events",
          turnId: "turn-ready",
          completedAt: "2026-04-06T00:00:04.000Z",
        },
        {
          threadId: "thread-running-late-events",
          turnId: "turn-running",
          completedAt: "2026-04-06T00:10:02.000Z",
        },
      ]);

      const rows = yield* sql<{
        readonly threadId: string;
        readonly threadUpdatedAt: string;
        readonly sessionUpdatedAt: string | null;
      }>`
        SELECT
          threads.thread_id AS "threadId",
          threads.updated_at AS "threadUpdatedAt",
          sessions.updated_at AS "sessionUpdatedAt"
        FROM projection_threads threads
        LEFT JOIN projection_thread_sessions sessions
          ON sessions.thread_id = threads.thread_id
        ORDER BY threads.thread_id ASC
      `;

      assert.deepStrictEqual(rows, [
        {
          threadId: "thread-old-turn-late-events",
          threadUpdatedAt: "2026-04-06T00:21:02.000Z",
          sessionUpdatedAt: "2026-04-06T00:21:02.500Z",
        },
        {
          threadId: "thread-ready-late-events",
          threadUpdatedAt: "2026-04-06T00:00:04.000Z",
          sessionUpdatedAt: "2026-04-06T00:00:04.000Z",
        },
        {
          threadId: "thread-running-late-events",
          threadUpdatedAt: "2026-04-06T00:10:02.000Z",
          sessionUpdatedAt: "2026-04-06T00:10:02.500Z",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("043: clears sessions that still point at terminal active turns", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 42 });

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          latest_turn_id,
          created_at,
          updated_at
        )
        VALUES
          (
            'thread-interrupted-active',
            'project',
            'Interrupted Active',
            '{"instanceId":"codex","model":"gpt-5"}',
            'turn-interrupted',
            '2026-05-24T15:32:41.260Z',
            '2026-05-24T15:44:04.415Z'
          ),
          (
            'thread-running-active',
            'project',
            'Running Active',
            '{"instanceId":"codex","model":"gpt-5"}',
            'turn-running',
            '2026-05-24T15:40:00.000Z',
            '2026-05-24T15:40:01.000Z'
          ),
          (
            'thread-running-null-active-terminal-latest',
            'project',
            'Running Null Active',
            '{"instanceId":"codex","model":"gpt-5"}',
            'turn-ready',
            '2026-05-24T15:50:00.000Z',
            '2026-05-24T15:50:02.000Z'
          )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-interrupted-active',
            'turn-interrupted',
            NULL,
            NULL,
            'interrupted',
            '2026-05-24T15:32:41.260Z',
            '2026-05-24T15:32:41.409Z',
            '2026-05-24T15:44:04.415Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-running-active',
            'turn-running',
            NULL,
            NULL,
            'running',
            '2026-05-24T15:40:00.000Z',
            '2026-05-24T15:40:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-running-null-active-terminal-latest',
            'turn-ready',
            NULL,
            NULL,
            'completed',
            '2026-05-24T15:50:00.000Z',
            '2026-05-24T15:50:01.000Z',
            '2026-05-24T15:50:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_instance_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-interrupted-active',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-interrupted',
            NULL,
            '2026-05-24T15:32:36.027Z'
          ),
          (
            'thread-running-active',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-running',
            NULL,
            '2026-05-24T15:40:01.000Z'
          ),
          (
            'thread-running-null-active-terminal-latest',
            'running',
            'codex',
            'codex',
            'full-access',
            NULL,
            NULL,
            '2026-05-24T15:50:01.000Z'
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 43 });

      const rows = yield* sql<{
        readonly threadId: string;
        readonly status: string;
        readonly activeTurnId: string | null;
        readonly updatedAt: string;
      }>`
        SELECT
          thread_id AS "threadId",
          status,
          active_turn_id AS "activeTurnId",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `;

      assert.deepStrictEqual(rows, [
        {
          threadId: "thread-interrupted-active",
          status: "interrupted",
          activeTurnId: null,
          updatedAt: "2026-05-24T15:44:04.415Z",
        },
        {
          threadId: "thread-running-active",
          status: "running",
          activeTurnId: "turn-running",
          updatedAt: "2026-05-24T15:40:01.000Z",
        },
        {
          threadId: "thread-running-null-active-terminal-latest",
          status: "ready",
          activeTurnId: null,
          updatedAt: "2026-05-24T15:50:02.000Z",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect(
    "044: repairs sessions and shell latest-turn pointers that still reference old active turns",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* runMigrations({ toMigrationInclusive: 43 });

        yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          latest_turn_id,
          created_at,
          updated_at
        )
        VALUES
          (
            'thread-stale-active',
            'project',
            'Stale Active',
            '{"instanceId":"codex","model":"gpt-5"}',
            'turn-old',
            '2026-05-24T20:00:00.000Z',
            '2026-05-24T20:01:00.000Z'
          ),
          (
            'thread-current-running',
            'project',
            'Current Running',
            '{"instanceId":"codex","model":"gpt-5"}',
            'turn-current',
            '2026-05-24T21:00:00.000Z',
            '2026-05-24T21:00:02.000Z'
          ),
          (
            'thread-terminal-active',
            'project',
            'Terminal Active',
            '{"instanceId":"codex","model":"gpt-5"}',
            'turn-terminal',
            '2026-05-24T22:00:00.000Z',
            '2026-05-24T22:00:02.000Z'
          )
      `;

        yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-stale-active',
            'turn-old',
            NULL,
            NULL,
            'running',
            '2026-05-24T20:00:01.000Z',
            '2026-05-24T20:00:02.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-stale-active',
            'turn-newer',
            NULL,
            NULL,
            'interrupted',
            '2026-05-24T20:10:00.000Z',
            '2026-05-24T20:10:01.000Z',
            '2026-05-24T20:10:30.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-current-running',
            'turn-current',
            NULL,
            NULL,
            'running',
            '2026-05-24T21:00:01.000Z',
            '2026-05-24T21:00:02.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-terminal-active',
            'turn-terminal',
            NULL,
            NULL,
            'completed',
            '2026-05-24T22:00:01.000Z',
            '2026-05-24T22:00:02.000Z',
            '2026-05-24T22:00:03.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

        yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_instance_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-stale-active',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-old',
            NULL,
            '2026-05-24T20:00:02.000Z'
          ),
          (
            'thread-current-running',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-current',
            NULL,
            '2026-05-24T21:00:02.000Z'
          ),
          (
            'thread-terminal-active',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-terminal',
            'old terminal error',
            '2026-05-24T22:00:02.000Z'
          )
      `;

        yield* runMigrations({ toMigrationInclusive: 44 });

        const sessionRows = yield* sql<{
          readonly threadId: string;
          readonly status: string;
          readonly activeTurnId: string | null;
          readonly lastError: string | null;
          readonly updatedAt: string;
        }>`
        SELECT
          thread_id AS "threadId",
          status,
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `;
        const threadRows = yield* sql<{
          readonly threadId: string;
          readonly latestTurnId: string | null;
        }>`
        SELECT
          thread_id AS "threadId",
          latest_turn_id AS "latestTurnId"
        FROM projection_threads
        ORDER BY thread_id ASC
      `;
        const oldTurnRows = yield* sql<{
          readonly state: string;
          readonly completedAt: string | null;
        }>`
        SELECT
          state,
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE thread_id = 'thread-stale-active'
          AND turn_id = 'turn-old'
      `;

        assert.deepStrictEqual(sessionRows, [
          {
            threadId: "thread-current-running",
            status: "running",
            activeTurnId: "turn-current",
            lastError: null,
            updatedAt: "2026-05-24T21:00:02.000Z",
          },
          {
            threadId: "thread-stale-active",
            status: "interrupted",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-05-24T20:10:30.000Z",
          },
          {
            threadId: "thread-terminal-active",
            status: "ready",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-05-24T22:00:03.000Z",
          },
        ]);
        assert.deepStrictEqual(threadRows, [
          {
            threadId: "thread-current-running",
            latestTurnId: "turn-current",
          },
          {
            threadId: "thread-stale-active",
            latestTurnId: "turn-newer",
          },
          {
            threadId: "thread-terminal-active",
            latestTurnId: "turn-terminal",
          },
        ]);
        assert.deepStrictEqual(oldTurnRows, [
          {
            state: "interrupted",
            completedAt: "2026-05-24T20:10:00.000Z",
          },
        ]);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("045: closes stale streaming messages whose turns are already terminal", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 44 });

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
        VALUES
          (
            'assistant-terminal-streaming',
            'thread-terminal',
            'turn-terminal',
            'assistant',
            'partial terminal text',
            NULL,
            1,
            '2026-05-24T23:16:34.769Z',
            '2026-05-24T23:16:38.666Z'
          ),
          (
            'assistant-running-streaming',
            'thread-running',
            'turn-running',
            'assistant',
            'partial running text',
            NULL,
            1,
            '2026-05-24T23:20:00.000Z',
            '2026-05-24T23:20:01.000Z'
          ),
          (
            'user-terminal-streaming',
            'thread-terminal',
            'turn-terminal',
            'user',
            'malformed user streaming row',
            NULL,
            1,
            '2026-05-24T23:21:00.000Z',
            '2026-05-24T23:21:01.000Z'
          )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-terminal',
            'turn-terminal',
            NULL,
            'assistant-terminal-streaming',
            'interrupted',
            '2026-05-24T23:16:30.000Z',
            '2026-05-24T23:16:31.000Z',
            '2026-05-25T07:48:30.960Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-running',
            'turn-running',
            NULL,
            'assistant-running-streaming',
            'running',
            '2026-05-24T23:20:00.000Z',
            '2026-05-24T23:20:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 45 });

      const rows = yield* sql<{
        readonly messageId: string;
        readonly isStreaming: number;
        readonly updatedAt: string;
      }>`
        SELECT
          message_id AS "messageId",
          is_streaming AS "isStreaming",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        ORDER BY message_id ASC
      `;

      assert.deepStrictEqual(rows, [
        {
          messageId: "assistant-running-streaming",
          isStreaming: 1,
          updatedAt: "2026-05-24T23:20:01.000Z",
        },
        {
          messageId: "assistant-terminal-streaming",
          isStreaming: 0,
          updatedAt: "2026-05-25T07:48:30.960Z",
        },
        {
          messageId: "user-terminal-streaming",
          isStreaming: 1,
          updatedAt: "2026-05-24T23:21:01.000Z",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect(
    "048: interrupts stale non-latest running turns and clears their streaming messages",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* runMigrations({ toMigrationInclusive: 47 });

        yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at
        )
        VALUES
          (
            'thread-stale',
            'project',
            'stale running',
            NULL,
            NULL,
            'turn-newer-completed',
            '2026-05-24T18:46:00.000Z',
            '2026-05-24T18:49:10.000Z'
          ),
          (
            'thread-live',
            'project',
            'live running',
            NULL,
            NULL,
            'turn-live',
            '2026-05-24T19:00:00.000Z',
            '2026-05-24T19:00:10.000Z'
          )
      `;

        yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_session_id,
          provider_thread_id,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-stale',
            'ready',
            'codex',
            'session-stale',
            'provider-thread-stale',
            NULL,
            NULL,
            '2026-05-24T18:49:10.000Z'
          ),
          (
            'thread-live',
            'running',
            'codex',
            'session-live',
            'provider-thread-live',
            'turn-live',
            NULL,
            '2026-05-24T19:00:10.000Z'
          )
      `;

        yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-stale',
            'turn-stale-running',
            'user-stale',
            'assistant-stale-streaming',
            'running',
            '2026-05-24T18:46:45.000Z',
            '2026-05-24T18:46:46.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-stale',
            'turn-newer-completed',
            'user-newer',
            'assistant-newer-completed',
            'completed',
            '2026-05-24T18:49:00.000Z',
            '2026-05-24T18:49:01.000Z',
            '2026-05-24T18:49:10.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-live',
            'turn-live',
            'user-live',
            'assistant-live-streaming',
            'running',
            '2026-05-24T19:00:00.000Z',
            '2026-05-24T19:00:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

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
        VALUES
          (
            'assistant-stale-streaming',
            'thread-stale',
            'turn-stale-running',
            'assistant',
            'stale partial text',
            NULL,
            1,
            '2026-05-24T18:46:54.000Z',
            '2026-05-24T18:47:04.000Z'
          ),
          (
            'assistant-live-streaming',
            'thread-live',
            'turn-live',
            'assistant',
            'live partial text',
            NULL,
            1,
            '2026-05-24T19:00:02.000Z',
            '2026-05-24T19:00:03.000Z'
          )
      `;

        yield* runMigrations({ toMigrationInclusive: 48 });

        const turns = yield* sql<{
          readonly threadId: string;
          readonly turnId: string;
          readonly state: string;
          readonly completedAt: string | null;
        }>`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          state,
          completed_at AS "completedAt"
        FROM projection_turns
        ORDER BY turn_id ASC
      `;

        assert.deepStrictEqual(turns, [
          {
            threadId: "thread-live",
            turnId: "turn-live",
            state: "running",
            completedAt: null,
          },
          {
            threadId: "thread-stale",
            turnId: "turn-newer-completed",
            state: "completed",
            completedAt: "2026-05-24T18:49:10.000Z",
          },
          {
            threadId: "thread-stale",
            turnId: "turn-stale-running",
            state: "interrupted",
            completedAt: "2026-05-24T18:49:00.000Z",
          },
        ]);

        const messages = yield* sql<{
          readonly messageId: string;
          readonly isStreaming: number;
          readonly updatedAt: string;
        }>`
        SELECT
          message_id AS "messageId",
          is_streaming AS "isStreaming",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        ORDER BY message_id ASC
      `;

        assert.deepStrictEqual(messages, [
          {
            messageId: "assistant-live-streaming",
            isStreaming: 1,
            updatedAt: "2026-05-24T19:00:03.000Z",
          },
          {
            messageId: "assistant-stale-streaming",
            isStreaming: 0,
            updatedAt: "2026-05-24T18:49:00.000Z",
          },
        ]);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect(
    "049: re-closes terminal checkpoint turns and stale non-latest running turns recreated after migration 048",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* runMigrations({ toMigrationInclusive: 48 });

        yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at
        )
        VALUES
          (
            'thread-terminal-reopened',
            'project',
            'terminal reopened',
            NULL,
            NULL,
            'turn-terminal',
            '2026-05-26T06:38:00.000Z',
            '2026-05-26T06:39:00.000Z'
          ),
          (
            'thread-stale-after-048',
            'project',
            'stale after 048',
            NULL,
            NULL,
            'turn-newer-completed',
            '2026-05-26T06:40:00.000Z',
            '2026-05-26T06:50:00.000Z'
          )
      `;

        yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_session_id,
          provider_thread_id,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-terminal-reopened',
            'running',
            'codex',
            'session-terminal',
            'provider-thread-terminal',
            'turn-terminal',
            NULL,
            '2026-05-26T06:38:57.422Z'
          ),
          (
            'thread-stale-after-048',
            'ready',
            'codex',
            'session-stale',
            'provider-thread-stale',
            NULL,
            NULL,
            '2026-05-26T06:50:00.000Z'
          )
      `;

        yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-terminal-reopened',
            'turn-terminal',
            'user-terminal',
            'assistant-terminal',
            'running',
            '2026-05-26T06:38:41.956Z',
            '2026-05-26T06:38:42.141Z',
            NULL,
            195,
            'refs/cafe/checkpoints/thread-terminal/turn/195',
            'ready',
            '[]'
          ),
          (
            'thread-stale-after-048',
            'turn-stale-running',
            'user-stale',
            'assistant-stale',
            'running',
            '2026-05-26T06:40:00.000Z',
            '2026-05-26T06:40:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-stale-after-048',
            'turn-newer-completed',
            'user-newer',
            'assistant-newer',
            'completed',
            '2026-05-26T06:50:00.000Z',
            '2026-05-26T06:50:01.000Z',
            '2026-05-26T06:50:02.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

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
        VALUES
          (
            'assistant-terminal',
            'thread-terminal-reopened',
            'turn-terminal',
            'assistant',
            'terminal text',
            NULL,
            1,
            '2026-05-26T06:38:49.000Z',
            '2026-05-26T06:38:55.000Z'
          ),
          (
            'assistant-stale',
            'thread-stale-after-048',
            'turn-stale-running',
            'assistant',
            'stale text',
            NULL,
            1,
            '2026-05-26T06:40:03.000Z',
            '2026-05-26T06:40:04.000Z'
          )
      `;

        yield* sql`
        INSERT INTO orchestration_events (
          event_id,
          aggregate_kind,
          stream_id,
          stream_version,
          event_type,
          occurred_at,
          command_id,
          causation_event_id,
          correlation_id,
          actor_kind,
          payload_json,
          metadata_json
        )
        VALUES (
          'evt-terminal-diff',
          'thread',
          'thread-terminal-reopened',
          1,
          'thread.turn-diff-completed',
          '2026-05-26T06:38:57.000Z',
          'cmd-terminal-diff',
          NULL,
          'cmd-terminal-diff',
          'system',
          '{"threadId":"thread-terminal-reopened","turnId":"turn-terminal","checkpointTurnCount":195,"checkpointRef":"refs/cafe/checkpoints/thread-terminal/turn/195","status":"ready","files":[],"assistantMessageId":"assistant-terminal","completedAt":"2026-05-26T06:38:57.000Z"}',
          '{}'
        )
      `;

        yield* runMigrations({ toMigrationInclusive: 49 });

        const turnRows = yield* sql<{
          readonly threadId: string;
          readonly turnId: string;
          readonly state: string;
          readonly completedAt: string | null;
        }>`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          state,
          completed_at AS "completedAt"
        FROM projection_turns
        ORDER BY thread_id ASC, requested_at ASC
      `;

        assert.deepStrictEqual(turnRows, [
          {
            threadId: "thread-stale-after-048",
            turnId: "turn-stale-running",
            state: "interrupted",
            completedAt: "2026-05-26T06:50:00.000Z",
          },
          {
            threadId: "thread-stale-after-048",
            turnId: "turn-newer-completed",
            state: "completed",
            completedAt: "2026-05-26T06:50:02.000Z",
          },
          {
            threadId: "thread-terminal-reopened",
            turnId: "turn-terminal",
            state: "completed",
            completedAt: "2026-05-26T06:38:57.000Z",
          },
        ]);

        const sessionRows = yield* sql<{
          readonly threadId: string;
          readonly status: string;
          readonly activeTurnId: string | null;
          readonly lastError: string | null;
        }>`
        SELECT
          thread_id AS "threadId",
          status,
          active_turn_id AS "activeTurnId",
          last_error AS "lastError"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `;

        assert.deepStrictEqual(sessionRows, [
          {
            threadId: "thread-stale-after-048",
            status: "ready",
            activeTurnId: null,
            lastError: null,
          },
          {
            threadId: "thread-terminal-reopened",
            status: "ready",
            activeTurnId: null,
            lastError: null,
          },
        ]);

        const messageRows = yield* sql<{
          readonly messageId: string;
          readonly isStreaming: number;
          readonly updatedAt: string;
        }>`
        SELECT
          message_id AS "messageId",
          is_streaming AS "isStreaming",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        ORDER BY message_id ASC
      `;

        assert.deepStrictEqual(messageRows, [
          {
            messageId: "assistant-stale",
            isStreaming: 0,
            updatedAt: "2026-05-26T06:50:00.000Z",
          },
          {
            messageId: "assistant-terminal",
            isStreaming: 0,
            updatedAt: "2026-05-26T06:38:57.000Z",
          },
        ]);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("051: repairs thread shells regressed by late older provider backfill", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 50 });

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at
        )
        VALUES (
          'thread-late-backfill',
          'project',
          'Late Backfill',
          NULL,
          NULL,
          'turn-old',
          '2026-05-26T11:00:00.000Z',
          '2026-05-26T11:15:00.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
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
        VALUES
          (
            'thread-late-backfill',
            'turn-old',
            NULL,
            'assistant-old',
            'completed',
            '2026-05-26T11:00:00.000Z',
            '2026-05-26T11:00:01.000Z',
            '2026-05-26T11:15:00.000Z',
            1,
            'refs/checkpoints/old',
            'ready',
            '[]'
          ),
          (
            'thread-late-backfill',
            'turn-new',
            NULL,
            'assistant-new',
            'completed',
            '2026-05-26T12:00:00.000Z',
            '2026-05-26T12:00:01.000Z',
            '2026-05-26T12:10:00.000Z',
            2,
            'refs/checkpoints/new',
            'ready',
            '[]'
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_instance_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES (
          'thread-late-backfill',
          'ready',
          'codex',
          'codex_astrea',
          'full-access',
          NULL,
          'stale error',
          '2026-05-26T11:15:00.000Z'
        )
      `;

      yield* runMigrations({ toMigrationInclusive: 51 });

      const rows = yield* sql<{
        readonly latestTurnId: string | null;
        readonly threadUpdatedAt: string;
        readonly sessionStatus: string;
        readonly activeTurnId: string | null;
        readonly lastError: string | null;
        readonly sessionUpdatedAt: string;
      }>`
        SELECT
          threads.latest_turn_id AS "latestTurnId",
          threads.updated_at AS "threadUpdatedAt",
          sessions.status AS "sessionStatus",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.updated_at AS "sessionUpdatedAt"
        FROM projection_threads threads
        JOIN projection_thread_sessions sessions
          ON sessions.thread_id = threads.thread_id
        WHERE threads.thread_id = 'thread-late-backfill'
      `;

      assert.deepEqual(rows, [
        {
          latestTurnId: "turn-new",
          threadUpdatedAt: "2026-05-26T12:10:00.000Z",
          sessionStatus: "ready",
          activeTurnId: null,
          lastError: null,
          sessionUpdatedAt: "2026-05-26T12:10:00.000Z",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
});
