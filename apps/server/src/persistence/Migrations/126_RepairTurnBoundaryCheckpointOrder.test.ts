import { CheckpointRef, EventId, MessageId, ThreadId, TurnId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { OrchestrationProjectionPipelineLive } from "../../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { OrchestrationProjectionPipeline } from "../../orchestration/Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  resolveThreadForkMessageCutoff,
  threadForkPrefix,
} from "../../orchestration/threadForkCutoff.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEventStoreLive } from "../Layers/OrchestrationEventStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";
import { repairTurnBoundaryCheckpointOrder } from "./126_RepairTurnBoundaryCheckpointOrder.ts";

const makeRepairProjectionLayer = () => {
  const baseLayer = OrchestrationEventStoreLive.pipe(
    Layer.provideMerge(RepositoryIdentityResolverLive),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "repair-turn-order-" })),
    Layer.provideMerge(TestSqliteClient.layerMemory()),
    Layer.provideMerge(NodeServices.layer),
  );
  return Layer.mergeAll(
    OrchestrationProjectionPipelineLive,
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(Layer.provideMerge(baseLayer));
};

it.effect(
  "repairs out-of-order turn counts from v0.2.16 migration 121 while preserving ordered, Claude-mismatched, active-rewind, and hard-deleted chats",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 125 });

      const now = "2026-12-08T00:00:00.000Z";
      const seedThread = (threadId: string, latestTurnId: string | null) => sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json,
          runtime_mode, interaction_mode, branch, worktree_path,
          latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          ${threadId}, NULL, ${threadId}, '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access', 'default', NULL, NULL,
          ${latestTurnId}, ${now}, ${now}, NULL, NULL
        )
      `;

      // 1. Database already hit by v0.2.16 buggy 121: t-1=2, t-2=3, t-3=1, plus later t-4=4.
      yield* seedThread("thread-inverted", "t-4");
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-inverted', 't-1', NULL, 'a-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            2, 'turn:thread-inverted:2', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-inverted', 't-2', NULL, 'a-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            3, 'turn:thread-inverted:3', 'ready', '[]', '2026-12-08T00:00:04.000Z'),
          ('thread-inverted', 't-3', NULL, 'a-3', 'completed',
            '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:06.000Z',
            1, 'turn:thread-inverted:1', 'ready', '[]', '2026-12-08T00:00:06.000Z'),
          ('thread-inverted', 't-4', NULL, 'a-4', 'completed',
            '2026-12-08T00:00:07.000Z', '2026-12-08T00:00:07.000Z', '2026-12-08T00:00:08.000Z',
            4, 'turn:thread-inverted:4', 'ready', '[]', '2026-12-08T00:00:08.000Z')
      `;

      // 2. Already ordered chat with a gap (1, 3) -> must stay untouched.
      yield* seedThread("thread-ordered-gap", "og-2");
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-ordered-gap', 'og-1', NULL, 'oga-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            1, 'refs/cafe/checkpoints/og-1', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-ordered-gap', 'og-2', NULL, 'oga-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            3, 'refs/cafe/checkpoints/og-3', 'ready', '[]', '2026-12-08T00:00:04.000Z')
      `;

      // 3. Claude chat with matching native turnCount=3 and consistent forkMessageIds -> repaired.
      yield* seedThread("thread-claude-ok", "c-3");
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode,
          status, last_seen_at, resume_cursor_json, runtime_payload_json
        ) VALUES (
          'thread-claude-ok', 'claudeAgent', 'claudeAgent', 'claudeAgent', 'full-access',
          'stopped', ${now},
          '{"resume":"71000000-0000-4000-8000-000000000010","turnCount":3,"forkMessageIds":{"ca-3":{"nativeId":"71000000-0000-4000-8000-000000000011","turnId":"c-3","turnCount":3}}}',
          '{}'
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-claude-ok', 'c-1', NULL, 'ca-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            2, 'turn:thread-claude-ok:2', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-claude-ok', 'c-2', NULL, 'ca-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            3, 'turn:thread-claude-ok:3', 'ready', '[]', '2026-12-08T00:00:04.000Z'),
          ('thread-claude-ok', 'c-3', NULL, 'ca-3', 'completed',
            '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:06.000Z',
            1, 'turn:thread-claude-ok:1', 'ready', '[]', '2026-12-08T00:00:06.000Z')
      `;

      // 4. Claude chat whose native turnCount=2 diverges from max=3 -> skipped.
      yield* seedThread("thread-claude-diverged", "cd-3");
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode,
          status, last_seen_at, resume_cursor_json, runtime_payload_json
        ) VALUES (
          'thread-claude-diverged', 'claudeAgent', 'claudeAgent', 'claudeAgent', 'full-access',
          'stopped', ${now}, '{"resume":"71000000-0000-4000-8000-000000000020","turnCount":2}', '{}'
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-claude-diverged', 'cd-1', NULL, 'cda-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            2, 'turn:thread-claude-diverged:2', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-claude-diverged', 'cd-2', NULL, 'cda-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            3, 'turn:thread-claude-diverged:3', 'ready', '[]', '2026-12-08T00:00:04.000Z'),
          ('thread-claude-diverged', 'cd-3', NULL, 'cda-3', 'completed',
            '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:06.000Z',
            1, 'turn:thread-claude-diverged:1', 'ready', '[]', '2026-12-08T00:00:06.000Z')
      `;

      // 5. Permanently deleted chat with residual inverted turn rows -> must be skipped.
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-retired', 'r-1', NULL, 'ra-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            2, 'turn:thread-retired:2', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-retired', 'r-2', NULL, 'ra-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            1, 'turn:thread-retired:1', 'ready', '[]', '2026-12-08T00:00:04.000Z')
      `;
      yield* sql`INSERT INTO hard_deleted_threads(thread_id, deleted_at) VALUES ('thread-retired', ${now})`;

      // 6. Chat with a workspace project-move fence -> fence advances with retired turns.
      yield* seedThread("thread-fenced", "f-3");
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-fenced', 'f-1', NULL, 'fa-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            2, 'turn:thread-fenced:2', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-fenced', 'f-2', NULL, 'fa-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            1, 'turn:thread-fenced:1', 'ready', '[]', '2026-12-08T00:00:04.000Z'),
          ('thread-fenced', 'f-3', NULL, 'fa-3', 'completed',
            '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:06.000Z',
            3, 'turn:thread-fenced:3', 'ready', '[]', '2026-12-08T00:00:06.000Z')
      `;
      yield* sql`
        INSERT INTO thread_checkpoint_workspace_fences (
          thread_id, invalid_through_turn_count, association_sequence, changed_at
        ) VALUES ('thread-fenced', 1, 10, ${now})
      `;
      yield* sql`
        INSERT INTO thread_checkpoint_retired_turns (thread_id, turn_id)
        VALUES ('thread-fenced', 'f-1'), ('thread-fenced', 'f-2')
      `;

      // 7. Chat with an active rewind transaction -> must be skipped.
      yield* seedThread("thread-rewinding", "rw-2");
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, adapter_key, runtime_mode,
          status, last_seen_at, resume_cursor_json, runtime_payload_json
        ) VALUES (
          'thread-rewinding', 'codex', 'codex', 'codex', 'full-access',
          'stopped', ${now}, '{}', '{}'
        )
      `;
      yield* sql`
        INSERT INTO provider_conversation_rewinds (
          thread_id, operation_id, phase, provider_instance_id, runtime_id,
          expected_control_sequence, retained_turn_count, removed_turn_count,
          first_removed_turn_id, original_session_json, candidate_session_json
        ) VALUES (
          'thread-rewinding', 'op-1', 'prepared', 'codex', 'rt-1',
          1, 1, 1, 'rw-2', '{}', NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          ('thread-rewinding', 'rw-1', NULL, 'rwa-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            2, 'turn:thread-rewinding:2', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          ('thread-rewinding', 'rw-2', NULL, 'rwa-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            1, 'turn:thread-rewinding:1', 'ready', '[]', '2026-12-08T00:00:04.000Z')
      `;

      expect(yield* runMigrations({ toMigrationInclusive: 126 })).toEqual([
        [126, "RepairTurnBoundaryCheckpointOrder"],
      ]);

      const readAllTurns = () => sql<{
        readonly threadId: string;
        readonly turnId: string;
        readonly checkpointTurnCount: number | null;
        readonly checkpointRef: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef"
        FROM projection_turns
        ORDER BY thread_id ASC, row_id ASC
      `;

      const afterFirstRun = yield* readAllTurns();
      expect(afterFirstRun).toEqual([
        // Claude diverged: unchanged
        {
          threadId: "thread-claude-diverged",
          turnId: "cd-1",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-claude-diverged:2",
        },
        {
          threadId: "thread-claude-diverged",
          turnId: "cd-2",
          checkpointTurnCount: 3,
          checkpointRef: "turn:thread-claude-diverged:3",
        },
        {
          threadId: "thread-claude-diverged",
          turnId: "cd-3",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-claude-diverged:1",
        },
        // Claude matching: repaired to 1, 2, 3
        {
          threadId: "thread-claude-ok",
          turnId: "c-1",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-claude-ok:1",
        },
        {
          threadId: "thread-claude-ok",
          turnId: "c-2",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-claude-ok:2",
        },
        {
          threadId: "thread-claude-ok",
          turnId: "c-3",
          checkpointTurnCount: 3,
          checkpointRef: "turn:thread-claude-ok:3",
        },
        // Fenced chat: repaired to 1, 2, 3
        {
          threadId: "thread-fenced",
          turnId: "f-1",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-fenced:1",
        },
        {
          threadId: "thread-fenced",
          turnId: "f-2",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-fenced:2",
        },
        {
          threadId: "thread-fenced",
          turnId: "f-3",
          checkpointTurnCount: 3,
          checkpointRef: "turn:thread-fenced:3",
        },
        // Inverted chat: repaired to 1, 2, 3, 4
        {
          threadId: "thread-inverted",
          turnId: "t-1",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-inverted:1",
        },
        {
          threadId: "thread-inverted",
          turnId: "t-2",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-inverted:2",
        },
        {
          threadId: "thread-inverted",
          turnId: "t-3",
          checkpointTurnCount: 3,
          checkpointRef: "turn:thread-inverted:3",
        },
        {
          threadId: "thread-inverted",
          turnId: "t-4",
          checkpointTurnCount: 4,
          checkpointRef: "turn:thread-inverted:4",
        },
        // Already ordered chat with gap: untouched
        {
          threadId: "thread-ordered-gap",
          turnId: "og-1",
          checkpointTurnCount: 1,
          checkpointRef: "refs/cafe/checkpoints/og-1",
        },
        {
          threadId: "thread-ordered-gap",
          turnId: "og-2",
          checkpointTurnCount: 3,
          checkpointRef: "refs/cafe/checkpoints/og-3",
        },
        // Hard-deleted chat: untouched
        {
          threadId: "thread-retired",
          turnId: "r-1",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-retired:2",
        },
        {
          threadId: "thread-retired",
          turnId: "r-2",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-retired:1",
        },
        // Active rewind: untouched
        {
          threadId: "thread-rewinding",
          turnId: "rw-1",
          checkpointTurnCount: 2,
          checkpointRef: "turn:thread-rewinding:2",
        },
        {
          threadId: "thread-rewinding",
          turnId: "rw-2",
          checkpointTurnCount: 1,
          checkpointRef: "turn:thread-rewinding:1",
        },
      ]);

      const fenceRow = yield* sql<{ readonly invalidThroughTurnCount: number }>`
        SELECT invalid_through_turn_count AS "invalidThroughTurnCount"
        FROM thread_checkpoint_workspace_fences
        WHERE thread_id = 'thread-fenced'
      `;
      expect(fenceRow).toEqual([{ invalidThroughTurnCount: 2 }]);

      // Running the repair logic a second time changes nothing more.
      yield* repairTurnBoundaryCheckpointOrder;
      expect(yield* readAllTurns()).toEqual(afterFirstRun);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "repaired rows work end-to-end with real fork cutoff filtering, next-turn max+1 allocation, and projection revert",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pipeline = yield* OrchestrationProjectionPipeline;
      const snapshotQuery = yield* ProjectionSnapshotQuery;

      yield* runMigrations({ toMigrationInclusive: 125 });

      const threadId = ThreadId.make("thread-e2e-repair");
      const now = "2026-12-08T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json,
          runtime_mode, interaction_mode, branch, worktree_path,
          latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          ${threadId}, NULL, 'Repaired chat', '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access', 'default', NULL, NULL,
          't-3', ${now}, ${now}, NULL, NULL
        )
      `;
      // Seed messages for t-1, t-2, t-3.
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at, updated_at
        ) VALUES
          ('u-1', ${threadId}, 't-1', 'user', 'First prompt', '[]', 0, '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z'),
          ('a-1', ${threadId}, 't-1', 'assistant', 'First reply', '[]', 0, '2026-12-08T00:00:02.000Z', '2026-12-08T00:00:02.000Z'),
          ('u-2', ${threadId}, 't-2', 'user', 'Second prompt', '[]', 0, '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z'),
          ('a-2', ${threadId}, 't-2', 'assistant', 'Second reply', '[]', 0, '2026-12-08T00:00:04.000Z', '2026-12-08T00:00:04.000Z'),
          ('u-3', ${threadId}, 't-3', 'user', 'Third prompt', '[]', 0, '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z'),
          ('a-3', ${threadId}, 't-3', 'assistant', 'Third reply', '[]', 0, '2026-12-08T00:00:06.000Z', '2026-12-08T00:00:06.000Z')
      `;
      // Seed v0.2.16 inverted turn counts: t-1=2, t-2=3, t-3=1.
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        ) VALUES
          (${threadId}, 't-1', 'u-1', 'a-1', 'completed',
            '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:01.000Z', '2026-12-08T00:00:02.000Z',
            2, 'turn:thread-e2e-repair:2', 'ready', '[]', '2026-12-08T00:00:02.000Z'),
          (${threadId}, 't-2', 'u-2', 'a-2', 'completed',
            '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:03.000Z', '2026-12-08T00:00:04.000Z',
            3, 'turn:thread-e2e-repair:3', 'ready', '[]', '2026-12-08T00:00:04.000Z'),
          (${threadId}, 't-3', 'u-3', 'a-3', 'completed',
            '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:05.000Z', '2026-12-08T00:00:06.000Z',
            1, 'turn:thread-e2e-repair:1', 'ready', '[]', '2026-12-08T00:00:06.000Z')
      `;

      expect(yield* runMigrations({ toMigrationInclusive: 126 })).toEqual([
        [126, "RepairTurnBoundaryCheckpointOrder"],
      ]);

      // 1. Fork cutoff filter keeps t-1 and t-2 and drops t-3 when forking at a-2.
      // Check 126 in isolation above. Runtime readers below require the
      // current database, including the provider content-ownership tables.
      yield* runMigrations();
      const detailBefore = yield* snapshotQuery.getThreadDetailById(threadId);
      expect(Option.isSome(detailBefore)).toBe(true);
      const threadBefore = Option.getOrThrow(detailBefore);
      expect(threadBefore.checkpoints.map((c) => [c.turnId, c.checkpointTurnCount])).toEqual([
        ["t-1", 1],
        ["t-2", 2],
        ["t-3", 3],
      ]);

      const cutoff = resolveThreadForkMessageCutoff(threadBefore, MessageId.make("a-2"));
      expect(cutoff).toEqual({
        sourceMessageId: MessageId.make("a-2"),
        turnId: TurnId.make("t-2"),
        retainedTurnCount: 2,
        includesCompleteTurn: true,
      });
      const forked = threadForkPrefix(threadBefore, cutoff, [
        MessageId.make("u-1"),
        MessageId.make("a-1"),
        MessageId.make("u-2"),
        MessageId.make("a-2"),
      ]);
      expect(forked.checkpoints.map((c) => [c.turnId, c.checkpointTurnCount])).toEqual([
        ["t-1", 1],
        ["t-2", 2],
      ]);

      // 2. Next new turn gets max + 1 (= 4) without a UNIQUE constraint clash.
      const nextTurnCount =
        threadBefore.checkpoints.reduce(
          (max, entry) => Math.max(max, entry.checkpointTurnCount),
          0,
        ) + 1;
      expect(nextTurnCount).toBe(4);
      yield* pipeline.projectEvent({
        sequence: 1,
        eventId: EventId.make("evt-turn-4"),
        aggregateKind: "thread",
        aggregateId: threadId,
        type: "thread.turn-diff-completed",
        occurredAt: "2026-12-08T00:00:08.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("t-4"),
          checkpointTurnCount: nextTurnCount,
          checkpointRef: CheckpointRef.make(`turn:${threadId}:${nextTurnCount}`),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("a-4"),
          completedAt: "2026-12-08T00:00:08.000Z",
        },
      });
      const detailAfterTurn4 = Option.getOrThrow(
        yield* snapshotQuery.getThreadDetailById(threadId),
      );
      expect(detailAfterTurn4.checkpoints.map((c) => [c.turnId, c.checkpointTurnCount])).toEqual([
        ["t-1", 1],
        ["t-2", 2],
        ["t-3", 3],
        ["t-4", 4],
      ]);

      // 3. Real revert to turn 2 keeps t-1 and t-2 (and their messages) and drops t-3 and t-4.
      yield* pipeline.projectEvent({
        sequence: 2,
        eventId: EventId.make("evt-revert-2"),
        aggregateKind: "thread",
        aggregateId: threadId,
        type: "thread.reverted",
        occurredAt: "2026-12-08T00:00:09.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          turnCount: 2,
        },
      });
      const detailAfterRevert = Option.getOrThrow(
        yield* snapshotQuery.getThreadDetailById(threadId),
      );
      expect(detailAfterRevert.checkpoints.map((c) => [c.turnId, c.checkpointTurnCount])).toEqual([
        ["t-1", 1],
        ["t-2", 2],
      ]);
      expect(detailAfterRevert.messages.map((m) => m.id)).toEqual(["u-1", "a-1", "u-2", "a-2"]);
      expect(detailAfterRevert.latestTurn?.turnId).toBe("t-2");
    }).pipe(Effect.provide(makeRepairProjectionLayer())),
);
