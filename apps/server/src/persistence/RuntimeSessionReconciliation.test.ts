import { MessageId, ProviderInstanceId, ThreadId, TurnId } from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ProjectionTurnRepositoryLive } from "./Layers/ProjectionTurns.ts";
import { ProviderSessionRuntimeRepositoryLive } from "./Layers/ProviderSessionRuntime.ts";
import { SqlitePersistenceMemory } from "./Layers/Sqlite.ts";
import { reconcileStoppedRuntimeSessions } from "./RuntimeSessionReconciliation.ts";
import { ProjectionTurnRepository } from "./Services/ProjectionTurns.ts";
import { ProviderSessionRuntimeRepository } from "./Services/ProviderSessionRuntime.ts";
import {
  hasActiveWorkOrImmediateFollowUp,
  isThreadBusyForFollowUpDispatch,
} from "./threadFollowUpQueue.ts";

const persistenceLayer = Layer.mergeAll(
  ProjectionTurnRepositoryLive,
  ProviderSessionRuntimeRepositoryLive,
).pipe(Layer.provideMerge(SqlitePersistenceMemory));

const insertThreadAndSession = (input: {
  readonly sql: SqlClient.SqlClient;
  readonly threadId: string;
  readonly latestTurnId: string | null;
  readonly sessionStatus: string;
  readonly activeTurnId: string | null;
  readonly updatedAt: string;
}) =>
  Effect.gen(function* () {
    yield* input.sql`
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
        updated_at
      )
      VALUES (
        ${input.threadId},
        NULL,
        ${input.threadId},
        '{"instanceId":"codex","model":"gpt-5-codex"}',
        'full-access',
        'default',
        NULL,
        NULL,
        ${input.latestTurnId},
        '2026-06-01T09:00:00.000Z',
        ${input.updatedAt}
      )
    `;

    yield* input.sql`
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
        ${input.threadId},
        ${input.sessionStatus},
        'codex',
        'codex',
        'full-access',
        ${input.activeTurnId},
        NULL,
        ${input.updatedAt}
      )
    `;
  });

it.effect(
  "closes a reachable null-ID pending placeholder alongside named turns under a stopped session and clears busyness",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const turns = yield* ProjectionTurnRepository;
      const runtimes = yield* ProviderSessionRuntimeRepository;

      const threadId = ThreadId.make("thread-stopped-pending-placeholder");
      const completedTurnId = TurnId.make("turn-completed");
      const orphanTurnId = TurnId.make("turn-orphan-running");
      const pendingMessageId = MessageId.make("user-pending-before-stop");
      const stoppedAt = "2026-06-01T09:51:00.000Z";

      yield* insertThreadAndSession({
        sql,
        threadId,
        latestTurnId: orphanTurnId,
        sessionStatus: "stopped",
        activeTurnId: null,
        updatedAt: stoppedAt,
      });

      // Reachable production write sequence: completed named turn + orphan
      // running named turn + null-ID pending turn placeholder from
      // replacePendingTurnStart (thread.turn-start-requested), followed by a
      // stopped runtime record with activeTurnId = null (provider.stopAll).
      yield* turns.upsertByTurnId({
        threadId,
        turnId: completedTurnId,
        pendingMessageId: MessageId.make("user-completed"),
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        assistantMessageId: MessageId.make("assistant-completed"),
        state: "completed",
        requestedAt: "2026-06-01T09:05:00.000Z",
        startedAt: "2026-06-01T09:05:01.000Z",
        completedAt: "2026-06-01T09:06:00.000Z",
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
      });

      yield* turns.upsertByTurnId({
        threadId,
        turnId: orphanTurnId,
        pendingMessageId: MessageId.make("user-orphan"),
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        assistantMessageId: null,
        state: "running",
        requestedAt: "2026-06-01T09:20:00.000Z",
        startedAt: "2026-06-01T09:20:01.000Z",
        completedAt: null,
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
      });

      yield* turns.replacePendingTurnStart({
        threadId,
        messageId: pendingMessageId,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        requestedAt: "2026-06-01T09:30:00.000Z",
      });

      yield* runtimes.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "stopped",
        lastSeenAt: stoppedAt,
        resumeCursor: { threadId: "codex-thread-stopped" },
        runtimePayload: {
          activeTurnId: null,
          lastRuntimeEvent: "provider.stopAll",
          lastRuntimeEventAt: stoppedAt,
        },
      });

      // Pre-reconciliation proof: the reachable null-ID pending placeholder
      // exists alongside the named turns and keeps the stopped thread busy.
      const pendingBefore = yield* turns.getPendingTurnStartByThreadId({ threadId });
      assert.isTrue(Option.isSome(pendingBefore));
      assert.isTrue(yield* isThreadBusyForFollowUpDispatch(sql, threadId));
      assert.isTrue(yield* hasActiveWorkOrImmediateFollowUp({ sql, threadId }));

      yield* reconcileStoppedRuntimeSessions;

      const rowsAfter = yield* sql<{
        readonly turnId: string | null;
        readonly pendingMessageId: string | null;
        readonly state: string;
        readonly requestedAt: string;
        readonly startedAt: string | null;
        readonly completedAt: string | null;
      }>`
          SELECT
            turn_id AS "turnId",
            pending_message_id AS "pendingMessageId",
            state,
            requested_at AS "requestedAt",
            started_at AS "startedAt",
            completed_at AS "completedAt"
          FROM projection_turns
          WHERE thread_id = ${threadId}
          ORDER BY requested_at ASC, row_id ASC
        `;

      assert.deepStrictEqual(rowsAfter, [
        {
          turnId: completedTurnId,
          pendingMessageId: "user-completed",
          state: "completed",
          requestedAt: "2026-06-01T09:05:00.000Z",
          startedAt: "2026-06-01T09:05:01.000Z",
          completedAt: "2026-06-01T09:06:00.000Z",
        },
        {
          turnId: orphanTurnId,
          pendingMessageId: "user-orphan",
          state: "interrupted",
          requestedAt: "2026-06-01T09:20:00.000Z",
          startedAt: "2026-06-01T09:20:01.000Z",
          completedAt: stoppedAt,
        },
        {
          turnId: null,
          pendingMessageId,
          state: "interrupted",
          requestedAt: "2026-06-01T09:30:00.000Z",
          startedAt: "2026-06-01T09:30:00.000Z",
          completedAt: stoppedAt,
        },
      ]);

      assert.isTrue(Option.isNone(yield* turns.getPendingTurnStartByThreadId({ threadId })));
      assert.isFalse(yield* isThreadBusyForFollowUpDispatch(sql, threadId));
      assert.isFalse(yield* hasActiveWorkOrImmediateFollowUp({ sql, threadId }));

      const decodedTurns = yield* turns.listByThreadId({ threadId });
      assert.strictEqual(decodedTurns.length, 3);

      // Idempotency: a second sweep does not mutate closed rows.
      yield* reconcileStoppedRuntimeSessions;
      const rowsAfterSecondRun = yield* sql<{
        readonly turnId: string | null;
        readonly pendingMessageId: string | null;
        readonly state: string;
        readonly requestedAt: string;
        readonly startedAt: string | null;
        readonly completedAt: string | null;
      }>`
          SELECT
            turn_id AS "turnId",
            pending_message_id AS "pendingMessageId",
            state,
            requested_at AS "requestedAt",
            started_at AS "startedAt",
            completed_at AS "completedAt"
          FROM projection_turns
          WHERE thread_id = ${threadId}
          ORDER BY requested_at ASC, row_id ASC
        `;
      assert.deepStrictEqual(rowsAfterSecondRun, rowsAfter);

      // A later turn-start request can still insert a fresh null-ID pending
      // placeholder alongside the interrupted null-ID row without conflict,
      // and reconciliation leaves that newer placeholder untouched.
      const newerMessageId = MessageId.make("user-pending-after-stop");
      const newerRequestedAt = "2026-06-01T09:55:00.000Z";
      yield* turns.replacePendingTurnStart({
        threadId,
        messageId: newerMessageId,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        requestedAt: newerRequestedAt,
      });

      yield* reconcileStoppedRuntimeSessions;

      const newerPending = yield* turns.getPendingTurnStartByThreadId({ threadId });
      assert.isTrue(Option.isSome(newerPending));
      if (Option.isSome(newerPending)) {
        assert.strictEqual(newerPending.value.messageId, newerMessageId);
        assert.strictEqual(newerPending.value.requestedAt, newerRequestedAt);
      }
    }).pipe(Effect.provide(persistenceLayer)),
);

it.effect(
  "preserves active, newer, foreign, non-null-activeTurnId, and terminal turns while closing exact orphan row_ids",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const stoppedAt = "2026-06-01T09:51:00.000Z";

      yield* insertThreadAndSession({
        sql,
        threadId: "thread-stopped-mixed",
        latestTurnId: "turn-newer-named",
        sessionStatus: "stopped",
        activeTurnId: null,
        updatedAt: stoppedAt,
      });
      yield* insertThreadAndSession({
        sql,
        threadId: "thread-active-runtime",
        latestTurnId: null,
        sessionStatus: "running",
        activeTurnId: null,
        updatedAt: stoppedAt,
      });
      yield* insertThreadAndSession({
        sql,
        threadId: "thread-stopped-with-active-turn",
        latestTurnId: "turn-still-owned",
        sessionStatus: "stopped",
        activeTurnId: null,
        updatedAt: stoppedAt,
      });
      yield* insertThreadAndSession({
        sql,
        threadId: "thread-foreign-no-runtime",
        latestTurnId: null,
        sessionStatus: "ready",
        activeTurnId: null,
        updatedAt: stoppedAt,
      });
      yield* insertThreadAndSession({
        sql,
        threadId: "thread-stopall-malformed",
        latestTurnId: "turn-stopall-named",
        sessionStatus: "running",
        activeTurnId: "turn-stopall-named",
        updatedAt: "2026-06-01T09:40:00.000Z",
      });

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
              'thread-stopped-mixed',
              'codex',
              'codex',
              'full-access',
              'stopped',
              ${stoppedAt},
              '{"threadId":"codex-mixed"}',
              '{"activeTurnId":null,"lastRuntimeEvent":"provider.stopAll"}',
              'codex'
            ),
            (
              'thread-active-runtime',
              'codex',
              'codex',
              'full-access',
              'running',
              ${stoppedAt},
              '{"threadId":"codex-active"}',
              '{"activeTurnId":null,"lastRuntimeEvent":"session.started"}',
              'codex'
            ),
            (
              'thread-stopped-with-active-turn',
              'codex',
              'codex',
              'full-access',
              'stopped',
              ${stoppedAt},
              '{"threadId":"codex-owned"}',
              '{"activeTurnId":"turn-still-owned","lastRuntimeEvent":"turn.started"}',
              'codex'
            ),
            (
              'thread-stopall-malformed',
              'codex',
              'codex',
              'full-access',
              'running',
              ${stoppedAt},
              '{"threadId":"codex-stopall"}',
              '{"activeTurnId":"turn-stopall-named","lastRuntimeEvent":"provider.stopAll","lastRuntimeEventAt":"2026-06-01T09:51:00.000Z"}',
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
            -- Same stopped thread: pre-stop null-ID pending -> MUST be interrupted
            (
              'thread-stopped-mixed',
              NULL,
              'msg-pre-stop-pending',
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
            -- Same stopped thread: post-stop null-ID pending -> MUST stay pending
            (
              'thread-stopped-mixed',
              NULL,
              'msg-post-stop-pending',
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
            -- Same stopped thread: pre-stop null-ID already error -> MUST stay error
            (
              'thread-stopped-mixed',
              NULL,
              'msg-pre-stop-error',
              NULL,
              'error',
              '2026-06-01T09:10:00.000Z',
              '2026-06-01T09:10:00.000Z',
              '2026-06-01T09:11:00.000Z',
              NULL,
              NULL,
              NULL,
              '[]'
            ),
            -- Same stopped thread: pre-stop named completed -> MUST stay completed
            (
              'thread-stopped-mixed',
              'turn-completed-named',
              'msg-completed-named',
              NULL,
              'completed',
              '2026-06-01T09:15:00.000Z',
              '2026-06-01T09:15:01.000Z',
              '2026-06-01T09:16:00.000Z',
              NULL,
              NULL,
              NULL,
              '[]'
            ),
            -- Same stopped thread: post-stop named running -> MUST stay running
            (
              'thread-stopped-mixed',
              'turn-newer-named',
              'msg-newer-named',
              NULL,
              'running',
              '2026-06-01T09:52:00.000Z',
              '2026-06-01T09:52:01.000Z',
              NULL,
              NULL,
              NULL,
              NULL,
              '[]'
            ),
            -- Active runtime thread: pre-stop null-ID pending -> MUST stay pending
            (
              'thread-active-runtime',
              NULL,
              'msg-active-pending',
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
            -- Stopped runtime with non-null activeTurnId -> MUST stay pending
            (
              'thread-stopped-with-active-turn',
              NULL,
              'msg-owned-pending',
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
            -- Foreign thread with no runtime row -> MUST stay pending
            (
              'thread-foreign-no-runtime',
              NULL,
              'msg-foreign-pending',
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
            -- Malformed stopAll runtime: named running + pre-stop null-ID pending -> BOTH MUST be interrupted
            (
              'thread-stopall-malformed',
              'turn-stopall-named',
              'msg-stopall-named',
              'assistant-stopall-streaming',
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
              'thread-stopall-malformed',
              NULL,
              'msg-stopall-pending',
              NULL,
              'pending',
              '2026-06-01T09:35:00.000Z',
              NULL,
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
              'assistant-stopall-streaming',
              'thread-stopall-malformed',
              'turn-stopall-named',
              'assistant',
              'partial text',
              NULL,
              1,
              '2026-06-01T09:20:02.000Z',
              '2026-06-01T09:20:03.000Z'
            ),
            (
              'assistant-stopall-draft',
              'thread-stopall-malformed',
              NULL,
              'assistant',
              'draft without turn id',
              NULL,
              1,
              '2026-06-01T09:35:02.000Z',
              '2026-06-01T09:35:03.000Z'
            )
        `;

      yield* reconcileStoppedRuntimeSessions;

      const turnRows = yield* sql<{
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

      assert.deepStrictEqual(turnRows, [
        {
          threadId: "thread-active-runtime",
          turnId: null,
          pendingMessageId: "msg-active-pending",
          state: "pending",
          startedAt: null,
          completedAt: null,
        },
        {
          threadId: "thread-foreign-no-runtime",
          turnId: null,
          pendingMessageId: "msg-foreign-pending",
          state: "pending",
          startedAt: null,
          completedAt: null,
        },
        {
          threadId: "thread-stopall-malformed",
          turnId: "turn-stopall-named",
          pendingMessageId: "msg-stopall-named",
          state: "interrupted",
          startedAt: "2026-06-01T09:20:01.000Z",
          completedAt: stoppedAt,
        },
        {
          threadId: "thread-stopall-malformed",
          turnId: null,
          pendingMessageId: "msg-stopall-pending",
          state: "interrupted",
          startedAt: "2026-06-01T09:35:00.000Z",
          completedAt: stoppedAt,
        },
        {
          threadId: "thread-stopped-mixed",
          turnId: "turn-completed-named",
          pendingMessageId: "msg-completed-named",
          state: "completed",
          startedAt: "2026-06-01T09:15:01.000Z",
          completedAt: "2026-06-01T09:16:00.000Z",
        },
        {
          threadId: "thread-stopped-mixed",
          turnId: "turn-newer-named",
          pendingMessageId: "msg-newer-named",
          state: "running",
          startedAt: "2026-06-01T09:52:01.000Z",
          completedAt: null,
        },
        {
          threadId: "thread-stopped-mixed",
          turnId: null,
          pendingMessageId: "msg-post-stop-pending",
          state: "pending",
          startedAt: null,
          completedAt: null,
        },
        {
          threadId: "thread-stopped-mixed",
          turnId: null,
          pendingMessageId: "msg-pre-stop-error",
          state: "error",
          startedAt: "2026-06-01T09:10:00.000Z",
          completedAt: "2026-06-01T09:11:00.000Z",
        },
        {
          threadId: "thread-stopped-mixed",
          turnId: null,
          pendingMessageId: "msg-pre-stop-pending",
          state: "interrupted",
          startedAt: "2026-06-01T09:30:00.000Z",
          completedAt: stoppedAt,
        },
        {
          threadId: "thread-stopped-with-active-turn",
          turnId: null,
          pendingMessageId: "msg-owned-pending",
          state: "pending",
          startedAt: null,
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
          WHERE thread_id = 'thread-stopall-malformed'
          ORDER BY message_id ASC
        `;
      assert.deepStrictEqual(messages, [
        {
          messageId: "assistant-stopall-draft",
          isStreaming: 1,
          updatedAt: "2026-06-01T09:35:03.000Z",
        },
        {
          messageId: "assistant-stopall-streaming",
          isStreaming: 0,
          updatedAt: stoppedAt,
        },
      ]);
    }).pipe(Effect.provide(persistenceLayer)),
);

it.effect("rolls back all reconciliation updates atomically if a later statement fails", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = "thread-atomic-rollback";
    const stoppedAt = "2026-06-01T09:51:00.000Z";

    yield* insertThreadAndSession({
      sql,
      threadId,
      latestTurnId: "turn-atomic",
      sessionStatus: "running",
      activeTurnId: "turn-atomic",
      updatedAt: "2026-06-01T09:40:00.000Z",
    });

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
          ${threadId},
          'codex',
          'codex',
          'full-access',
          'running',
          ${stoppedAt},
          '{"threadId":"codex-atomic"}',
          '{"activeTurnId":"turn-atomic","lastRuntimeEvent":"provider.stopAll","lastRuntimeEventAt":"2026-06-01T09:51:00.000Z"}',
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
            ${threadId},
            'turn-atomic',
            'msg-atomic-named',
            'assistant-atomic',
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
            ${threadId},
            NULL,
            'msg-atomic-pending',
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
          'assistant-atomic',
          ${threadId},
          'turn-atomic',
          'assistant',
          'partial atomic text',
          NULL,
          1,
          '2026-06-01T09:20:02.000Z',
          '2026-06-01T09:20:03.000Z'
        )
      `;

    yield* sql`
        CREATE TRIGGER test_abort_session_reconcile
        BEFORE UPDATE ON projection_thread_sessions
        WHEN NEW.thread_id = 'thread-atomic-rollback'
        BEGIN
          SELECT RAISE(ABORT, 'simulated reconciliation failure');
        END
      `;

    const exit = yield* Effect.ensuring(
      Effect.exit(reconcileStoppedRuntimeSessions),
      sql`DROP TRIGGER IF EXISTS test_abort_session_reconcile`.pipe(Effect.ignore),
    );
    assert.isTrue(Exit.isFailure(exit));

    const [runtime] = yield* sql<{
      readonly status: string;
      readonly activeTurnId: string | null;
    }>`
        SELECT
          status,
          json_extract(runtime_payload_json, '$.activeTurnId') AS "activeTurnId"
        FROM provider_session_runtime
        WHERE thread_id = ${threadId}
      `;
    assert.deepStrictEqual(runtime, {
      status: "running",
      activeTurnId: "turn-atomic",
    });

    const turnStates = yield* sql<{
      readonly turnId: string | null;
      readonly state: string;
      readonly startedAt: string | null;
      readonly completedAt: string | null;
    }>`
        SELECT
          turn_id AS "turnId",
          state,
          started_at AS "startedAt",
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
        ORDER BY requested_at ASC
      `;
    assert.deepStrictEqual(turnStates, [
      {
        turnId: "turn-atomic",
        state: "running",
        startedAt: "2026-06-01T09:20:01.000Z",
        completedAt: null,
      },
      {
        turnId: null,
        state: "pending",
        startedAt: null,
        completedAt: null,
      },
    ]);

    const [message] = yield* sql<{ readonly isStreaming: number }>`
        SELECT is_streaming AS "isStreaming"
        FROM projection_thread_messages
        WHERE message_id = 'assistant-atomic'
      `;
    assert.deepStrictEqual(message, { isStreaming: 1 });

    const [thread] = yield* sql<{ readonly updatedAt: string }>`
        SELECT updated_at AS "updatedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
      `;
    assert.deepStrictEqual(thread, { updatedAt: "2026-06-01T09:40:00.000Z" });
  }).pipe(Effect.provide(persistenceLayer)),
);
