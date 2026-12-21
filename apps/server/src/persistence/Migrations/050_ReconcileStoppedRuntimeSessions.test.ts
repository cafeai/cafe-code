import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

describe("Runtime session reconciliation migrations (050, 052)", () => {
  it.effect("050: interrupts orphan running turns when the runtime is stopped", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 49 });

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
            'thread-orphan-stopped',
            'project',
            'orphan stopped',
            NULL,
            NULL,
            'turn-orphan',
            '2026-06-01T09:00:00.000Z',
            '2026-06-01T09:59:00.000Z'
          ),
          (
            'thread-runtime-active',
            'project',
            'runtime active',
            NULL,
            NULL,
            'turn-active',
            '2026-06-01T09:00:00.000Z',
            '2026-06-01T09:59:00.000Z'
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
            'thread-orphan-stopped',
            'ready',
            'codex',
            'codex',
            'full-access',
            NULL,
            NULL,
            '2026-06-01T09:51:00.000Z'
          ),
          (
            'thread-runtime-active',
            'running',
            'codex',
            'codex',
            'full-access',
            'turn-active',
            NULL,
            '2026-06-01T09:51:00.000Z'
          )
      `;

      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json,
          provider_instance_id
        )
        VALUES
          (
            'thread-orphan-stopped',
            'codex',
            'codex',
            'full-access',
            'stopped',
            '2026-06-01T09:51:00.000Z',
            '{"threadId":"codex-thread"}',
            '{"activeTurnId":null,"lastRuntimeEvent":"provider.stopAll"}',
            'codex'
          ),
          (
            'thread-runtime-active',
            'codex',
            'codex',
            'full-access',
            'running',
            '2026-06-01T09:51:00.000Z',
            '{"threadId":"codex-thread-active"}',
            '{"activeTurnId":"turn-active","lastRuntimeEvent":"turn.started"}',
            'codex'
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
            'thread-orphan-stopped',
            'turn-orphan',
            'user-orphan',
            'assistant-orphan-streaming',
            'running',
            '2026-06-01T09:20:00.000Z',
            '2026-06-01T09:20:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-orphan-stopped',
            'turn-after-stop',
            'user-after-stop',
            'assistant-after-stop',
            'running',
            '2026-06-01T09:52:00.000Z',
            '2026-06-01T09:52:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-runtime-active',
            'turn-active',
            'user-active',
            'assistant-active-streaming',
            'running',
            '2026-06-01T09:20:00.000Z',
            '2026-06-01T09:20:01.000Z',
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
            'assistant-orphan-streaming',
            'thread-orphan-stopped',
            'turn-orphan',
            'assistant',
            'orphan partial text',
            NULL,
            1,
            '2026-06-01T09:20:02.000Z',
            '2026-06-01T09:20:03.000Z'
          ),
          (
            'assistant-after-stop',
            'thread-orphan-stopped',
            'turn-after-stop',
            'assistant',
            'newer partial text',
            NULL,
            1,
            '2026-06-01T09:52:02.000Z',
            '2026-06-01T09:52:03.000Z'
          ),
          (
            'assistant-active-streaming',
            'thread-runtime-active',
            'turn-active',
            'assistant',
            'active partial text',
            NULL,
            1,
            '2026-06-01T09:20:02.000Z',
            '2026-06-01T09:20:03.000Z'
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 50 });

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
        ORDER BY thread_id ASC, turn_id ASC
      `;

      assert.deepStrictEqual(turns, [
        {
          threadId: "thread-orphan-stopped",
          turnId: "turn-after-stop",
          state: "running",
          completedAt: null,
        },
        {
          threadId: "thread-orphan-stopped",
          turnId: "turn-orphan",
          state: "interrupted",
          completedAt: "2026-06-01T09:51:00.000Z",
        },
        {
          threadId: "thread-runtime-active",
          turnId: "turn-active",
          state: "running",
          completedAt: null,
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
          messageId: "assistant-active-streaming",
          isStreaming: 1,
          updatedAt: "2026-06-01T09:20:03.000Z",
        },
        {
          messageId: "assistant-after-stop",
          isStreaming: 1,
          updatedAt: "2026-06-01T09:52:03.000Z",
        },
        {
          messageId: "assistant-orphan-streaming",
          isStreaming: 0,
          updatedAt: "2026-06-01T09:51:00.000Z",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("052: normalizes interrupted stopAll markers and clears projected active turns", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 51 });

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
          'thread-stopall-marker',
          'project',
          'runtime stop marker',
          NULL,
          NULL,
          'turn-stopall-marker',
          '2026-05-26T22:18:45.444Z',
          '2026-05-26T22:35:59.607Z'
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
          'thread-stopall-marker',
          'running',
          'codex',
          'codex_astrea',
          'full-access',
          'turn-stopall-marker',
          NULL,
          '2026-05-26T22:35:59.607Z'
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
        VALUES (
          'thread-stopall-marker',
          'turn-stopall-marker',
          'user-stopall-marker',
          'assistant-stopall-marker',
          'running',
          '2026-05-26T22:18:45.444Z',
          '2026-05-26T22:18:46.665Z',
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
        VALUES (
          'assistant-stopall-marker',
          'thread-stopall-marker',
          'turn-stopall-marker',
          'assistant',
          'partial text',
          NULL,
          1,
          '2026-05-26T22:35:58.647Z',
          '2026-05-26T22:35:59.607Z'
        )
      `;

      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json,
          provider_instance_id
        )
        VALUES (
          'thread-stopall-marker',
          'codex',
          'codex',
          'full-access',
          'running',
          '2026-05-26T22:36:41.900Z',
          '{"threadId":"codex-thread"}',
          '{"activeTurnId":"turn-stopall-marker","lastRuntimeEvent":"provider.stopAll","lastRuntimeEventAt":"2026-05-26T22:36:41.900Z"}',
          'codex_astrea'
        )
      `;

      yield* runMigrations({ toMigrationInclusive: 52 });

      const rows = yield* sql<{
        readonly runtimeStatus: string;
        readonly runtimeActiveTurnId: string | null;
        readonly sessionStatus: string;
        readonly sessionActiveTurnId: string | null;
        readonly turnState: string;
        readonly turnCompletedAt: string | null;
        readonly messageIsStreaming: number;
      }>`
        SELECT
          runtime.status AS "runtimeStatus",
          json_extract(runtime.runtime_payload_json, '$.activeTurnId') AS "runtimeActiveTurnId",
          sessions.status AS "sessionStatus",
          sessions.active_turn_id AS "sessionActiveTurnId",
          turns.state AS "turnState",
          turns.completed_at AS "turnCompletedAt",
          messages.is_streaming AS "messageIsStreaming"
        FROM provider_session_runtime runtime
        JOIN projection_thread_sessions sessions
          ON sessions.thread_id = runtime.thread_id
        JOIN projection_turns turns
          ON turns.thread_id = runtime.thread_id
         AND turns.turn_id = 'turn-stopall-marker'
        JOIN projection_thread_messages messages
          ON messages.thread_id = runtime.thread_id
         AND messages.message_id = 'assistant-stopall-marker'
        WHERE runtime.thread_id = 'thread-stopall-marker'
      `;

      assert.deepStrictEqual(rows, [
        {
          runtimeStatus: "stopped",
          runtimeActiveTurnId: null,
          sessionStatus: "stopped",
          sessionActiveTurnId: null,
          turnState: "interrupted",
          turnCompletedAt: "2026-05-26T22:36:41.900Z",
          messageIsStreaming: 0,
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
});

it.effect(
  "050_ReconcileStoppedRuntimeSessions interrupts pre-stop null-ID pending placeholders alongside named turns inside the migration transaction",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 49 });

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
            'thread-pending-stopped',
            'project',
            'pending stopped',
            NULL,
            NULL,
            'turn-named-running',
            '2026-06-01T09:00:00.000Z',
            '2026-06-01T09:51:00.000Z'
          ),
          (
            'thread-pending-active',
            'project',
            'pending active',
            NULL,
            NULL,
            NULL,
            '2026-06-01T09:00:00.000Z',
            '2026-06-01T09:51:00.000Z'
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
            'thread-pending-stopped',
            'stopped',
            'codex',
            'codex',
            'full-access',
            NULL,
            NULL,
            '2026-06-01T09:51:00.000Z'
          ),
          (
            'thread-pending-active',
            'running',
            'codex',
            'codex',
            'full-access',
            NULL,
            NULL,
            '2026-06-01T09:51:00.000Z'
          )
      `;

      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json,
          provider_instance_id
        )
        VALUES
          (
            'thread-pending-stopped',
            'codex',
            'codex',
            'full-access',
            'stopped',
            '2026-06-01T09:51:00.000Z',
            '{"threadId":"codex-thread-pending"}',
            '{"activeTurnId":null,"lastRuntimeEvent":"provider.stopAll"}',
            'codex'
          ),
          (
            'thread-pending-active',
            'codex',
            'codex',
            'full-access',
            'running',
            '2026-06-01T09:51:00.000Z',
            '{"threadId":"codex-thread-active"}',
            '{"activeTurnId":null,"lastRuntimeEvent":"session.started"}',
            'codex'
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
            'thread-pending-stopped',
            'turn-named-running',
            'user-named-running',
            NULL,
            'running',
            '2026-06-01T09:20:00.000Z',
            '2026-06-01T09:20:01.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-pending-stopped',
            NULL,
            'user-null-pending-before-stop',
            NULL,
            'pending',
            '2026-06-01T09:30:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-pending-stopped',
            NULL,
            'user-null-pending-after-stop',
            NULL,
            'pending',
            '2026-06-01T09:52:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-pending-active',
            NULL,
            'user-null-pending-active',
            NULL,
            'pending',
            '2026-06-01T09:30:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 50 });

      const turns = yield* sql<{
        readonly threadId: string;
        readonly turnId: string | null;
        readonly pendingMessageId: string | null;
        readonly state: string;
        readonly startedAt: string | null;
        readonly completedAt: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          pending_message_id AS "pendingMessageId",
          state,
          started_at AS "startedAt",
          completed_at AS "completedAt"
        FROM projection_turns
        ORDER BY thread_id ASC, pending_message_id ASC
      `;

      assert.deepStrictEqual(turns, [
        {
          threadId: "thread-pending-active",
          turnId: null,
          pendingMessageId: "user-null-pending-active",
          state: "pending",
          startedAt: null,
          completedAt: null,
        },
        {
          threadId: "thread-pending-stopped",
          turnId: "turn-named-running",
          pendingMessageId: "user-named-running",
          state: "interrupted",
          startedAt: "2026-06-01T09:20:01.000Z",
          completedAt: "2026-06-01T09:51:00.000Z",
        },
        {
          threadId: "thread-pending-stopped",
          turnId: null,
          pendingMessageId: "user-null-pending-after-stop",
          state: "pending",
          startedAt: null,
          completedAt: null,
        },
        {
          threadId: "thread-pending-stopped",
          turnId: null,
          pendingMessageId: "user-null-pending-before-stop",
          state: "interrupted",
          startedAt: "2026-06-01T09:30:00.000Z",
          completedAt: "2026-06-01T09:51:00.000Z",
        },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
