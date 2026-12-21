import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

describe("Security fence and tombstone migrations (065, 067, 113)", () => {
  it.effect(
    "065: installs an immutable cross-process fence without affecting surviving threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 64 });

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
        ) VALUES
          (
            'thread-hard-deleted',
            'project-migration-65',
            'Delete me',
            NULL,
            NULL,
            NULL,
            '2026-08-25T00:00:00.000Z',
            '2026-08-25T00:00:00.000Z'
          ),
          (
            'thread-survivor',
            'project-migration-65',
            'Keep me',
            NULL,
            NULL,
            NULL,
            '2026-08-25T00:00:00.000Z',
            '2026-08-25T00:00:00.000Z'
          )
      `;

        yield* runMigrations({ toMigrationInclusive: 65 });
        yield* sql`
        INSERT INTO hard_deleted_threads (thread_id, deleted_at)
        VALUES ('thread-hard-deleted', '2026-08-25T00:01:00.000Z')
      `;

        const staleEventWrite = yield* Effect.result(sql`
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
        ) VALUES (
          'event-after-hard-delete',
          'thread',
          'thread-hard-deleted',
          1,
          'thread.activity-appended',
          '2026-08-25T00:02:00.000Z',
          'command-after-hard-delete',
          NULL,
          'command-after-hard-delete',
          'provider',
          '{}',
          '{}'
        )
      `);
        assert.equal(staleEventWrite._tag, "Failure");

        const staleReceiptWrite = yield* Effect.result(sql`
        INSERT INTO orchestration_command_receipts (
          command_id,
          aggregate_kind,
          aggregate_id,
          accepted_at,
          result_sequence,
          status,
          error
        ) VALUES (
          'command-after-hard-delete',
          'thread',
          'thread-hard-deleted',
          '2026-08-25T00:02:00.000Z',
          1,
          'rejected',
          'retired'
        )
      `);
        assert.equal(staleReceiptWrite._tag, "Failure");

        const staleProviderWrite = yield* Effect.result(sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json
        ) VALUES (
          'thread-hard-deleted',
          'codex',
          'codex:default',
          'full-access',
          'running',
          '2026-08-25T00:02:00.000Z',
          NULL,
          NULL
        )
      `);
        assert.equal(staleProviderWrite._tag, "Failure");

        const staleProjectionUpdate = yield* Effect.result(sql`
        UPDATE projection_threads
        SET title = 'Resurrected'
        WHERE thread_id = 'thread-hard-deleted'
      `);
        assert.equal(staleProjectionUpdate._tag, "Failure");

        const staleProjectionInsert = yield* Effect.result(sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          created_at
        ) VALUES (
          'activity-retired-migration-65',
          'thread-hard-deleted',
          NULL,
          'info',
          'runtime.note',
          'must be rejected',
          '{}',
          '2026-08-25T00:02:00.000Z'
        )
      `);
        assert.equal(staleProjectionInsert._tag, "Failure");

        // A different thread continues through the same guarded tables.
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
        ) VALUES (
          'activity-survivor-migration-65',
          'thread-survivor',
          NULL,
          'info',
          'runtime.note',
          'survivor remains writable',
          '{}',
          '2026-08-25T00:02:00.000Z'
        )
      `;

        const tombstoneDelete = yield* Effect.result(sql`
        DELETE FROM hard_deleted_threads
        WHERE thread_id = 'thread-hard-deleted'
      `);
        assert.equal(tombstoneDelete._tag, "Failure");

        const counts = yield* sql<{
          readonly tombstones: number;
          readonly retiredActivities: number;
          readonly survivorActivities: number;
        }>`
        SELECT
          (SELECT COUNT(*) FROM hard_deleted_threads) AS tombstones,
          (
            SELECT COUNT(*)
            FROM projection_thread_activities
            WHERE thread_id = 'thread-hard-deleted'
          ) AS "retiredActivities",
          (
            SELECT COUNT(*)
            FROM projection_thread_activities
            WHERE thread_id = 'thread-survivor'
          ) AS "survivorActivities"
      `;
        assert.deepEqual(counts, [
          {
            tombstones: 1,
            retiredActivities: 0,
            survivorActivities: 1,
          },
        ]);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("067: stores only valid private SHA-256 commitments owned by a thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 66 });
      yield* runMigrations({ toMigrationInclusive: 67 });

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at
        ) VALUES (
          'project-attachment-commitment',
          'Attachment commitment',
          '/tmp/project-attachment-commitment',
          NULL,
          '[]',
          '2026-08-31T00:00:00.000Z',
          '2026-08-31T00:00:00.000Z'
        )
      `;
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
        ) VALUES (
          'thread-attachment-commitment',
          'project-attachment-commitment',
          'Attachment commitment',
          NULL,
          NULL,
          NULL,
          '2026-08-31T00:00:00.000Z',
          '2026-08-31T00:00:00.000Z'
        )
      `;

      yield* sql`
        INSERT INTO attachment_content_commitments (
          attachment_id,
          thread_id,
          content_sha256,
          size_bytes
        ) VALUES (
          'thread-attachment-commitment-00000000-0000-4000-8000-000000000001',
          'thread-attachment-commitment',
          ${"a".repeat(64)},
          4
        )
      `;

      const malformedDigest = yield* Effect.result(sql`
        INSERT INTO attachment_content_commitments (
          attachment_id,
          thread_id,
          content_sha256,
          size_bytes
        ) VALUES (
          'thread-attachment-commitment-00000000-0000-4000-8000-000000000002',
          'thread-attachment-commitment',
          ${"g".repeat(64)},
          4
        )
      `);
      assert.equal(malformedDigest._tag, "Failure");

      const unknownThread = yield* Effect.result(sql`
        INSERT INTO attachment_content_commitments (
          attachment_id,
          thread_id,
          content_sha256,
          size_bytes
        ) VALUES (
          'unknown-thread-00000000-0000-4000-8000-000000000001',
          'unknown-thread',
          ${"b".repeat(64)},
          4
        )
      `);
      assert.equal(unknownThread._tag, "Failure");

      yield* sql`
        DELETE FROM projection_threads
        WHERE thread_id = 'thread-attachment-commitment'
      `;
      const rows = yield* sql<{ readonly attachmentId: string }>`
        SELECT attachment_id AS "attachmentId"
        FROM attachment_content_commitments
      `;
      assert.deepEqual(rows, []);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("113: creates follow-up queue tables and hard-deleted tombstone triggers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 112 });

      expect(yield* runMigrations({ toMigrationInclusive: 113 })).toEqual([
        [113, "ThreadFollowUpQueue"],
      ]);

      const now = "2026-12-07T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json,
          runtime_mode, interaction_mode, branch, worktree_path,
          latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          'thread-live', NULL, 'Live thread', '{"instanceId":"codex","model":"gpt-5.4"}',
          'full-access', 'default', NULL, NULL,
          NULL, ${now}, ${now}, NULL, NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_follow_ups (
          thread_id, item_id, sort_order, revision, prompt_text,
          attachments_json, model_selection_json, delivery_priority,
          axiom_web_enabled, axiom_command_json, axiom_mcp_revision,
          runtime_mode, interaction_mode, queued_at, updated_at,
          blocked_code, blocked_reason
        ) VALUES (
          'thread-live', 'item-1', 0, 1, 'Queued prompt',
          '[]', '{"instanceId":"codex","model":"gpt-5.4"}', NULL,
          NULL, NULL, NULL,
          'full-access', 'default', ${now}, ${now},
          NULL, NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_follow_up_state (thread_id, paused, updated_at)
        VALUES ('thread-live', 1, ${now})
      `;

      yield* sql`
        INSERT INTO hard_deleted_threads (thread_id, deleted_at)
        VALUES ('thread-retired', ${now})
      `;
      yield* sql`PRAGMA foreign_keys = OFF`;
      const retiredInsert = yield* Effect.result(sql`
        INSERT INTO projection_thread_follow_ups (
          thread_id, item_id, sort_order, revision, prompt_text,
          attachments_json, model_selection_json, delivery_priority,
          axiom_web_enabled, axiom_command_json, axiom_mcp_revision,
          runtime_mode, interaction_mode, queued_at, updated_at,
          blocked_code, blocked_reason
        ) VALUES (
          'thread-retired', 'item-retired', 0, 1, 'Nope',
          '[]', '{"instanceId":"codex","model":"gpt-5.4"}', NULL,
          NULL, NULL, NULL,
          'full-access', 'default', ${now}, ${now},
          NULL, NULL
        )
      `);
      expect(retiredInsert._tag).toBe("Failure");

      const retiredStateInsert = yield* Effect.result(sql`
        INSERT INTO projection_thread_follow_up_state (thread_id, paused, updated_at)
        VALUES ('thread-retired', 0, ${now})
      `);
      expect(retiredStateInsert._tag).toBe("Failure");

      expect(yield* runMigrations({ toMigrationInclusive: 113 })).toEqual([]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
});
