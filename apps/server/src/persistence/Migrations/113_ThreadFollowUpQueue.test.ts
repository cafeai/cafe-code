import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect("creates follow-up queue tables and hard-deleted tombstone triggers", () =>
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
