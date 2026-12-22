import { assert, expect, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { seedScheduledFollowUp } from "../../orchestration/scheduledFollowUp.testSupport.ts";
import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

const encodeModelSelection = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

it.effect("upgrades current chat intent while preserving native and attempted work", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 109 });
    const now = "2026-11-25T00:00:00.000Z";
    const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "fixture" };
    for (const [id, runtimeMode, interactionMode] of [
      ["restricted", "approval-required", "default"],
      ["auto", "full-access", "auto"],
      ["plan", "full-access", "plan"],
    ] as const) {
      const threadId = ThreadId.make(id);
      yield* sql`INSERT INTO projection_threads
        (thread_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
        VALUES (${threadId}, 'Fixture', ${encodeModelSelection(modelSelection)}, ${runtimeMode},
          ${interactionMode}, ${now}, ${now})`;
      yield* seedScheduledFollowUp(sql, { threadId, modelSelection, runtimeMode, createdAt: now });
    }
    yield* sql`INSERT INTO projection_thread_sessions
      (thread_id, status, provider_name, provider_instance_id, runtime_mode, active_turn_id, updated_at)
      VALUES ('restricted', 'running', 'claudeAgent', 'claudeAgent', 'approval-required', 'native-turn', ${now})`;
    yield* sql`UPDATE scheduled_followup_runs
      SET state = 'dispatching', attempt_at = ${now}
      WHERE thread_id = 'auto'`;
    yield* runMigrations({ toMigrationInclusive: 110 });
    assert.deepEqual(
      yield* sql`SELECT thread_id, runtime_mode, interaction_mode, updated_at
        FROM projection_threads ORDER BY thread_id`,
      [
        {
          thread_id: "auto",
          runtime_mode: "full-access",
          interaction_mode: "default",
          updated_at: now,
        },
        {
          thread_id: "plan",
          runtime_mode: "full-access",
          interaction_mode: "plan",
          updated_at: now,
        },
        {
          thread_id: "restricted",
          runtime_mode: "full-access",
          interaction_mode: "default",
          updated_at: now,
        },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT runtime_mode, status, active_turn_id FROM projection_thread_sessions`,
      [{ runtime_mode: "approval-required", status: "running", active_turn_id: "native-turn" }],
    );
    assert.deepEqual(
      yield* sql`SELECT thread_id, state, revision, permission_ceiling
        FROM scheduled_followups ORDER BY thread_id`,
      [
        {
          thread_id: "auto",
          state: "needs_attention",
          revision: 2,
          permission_ceiling: "full-access",
        },
        { thread_id: "plan", state: "active", revision: 1, permission_ceiling: "full-access" },
        {
          thread_id: "restricted",
          state: "needs_attention",
          revision: 2,
          permission_ceiling: "approval-required",
        },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT thread_id, state, error_code, attempt_at FROM scheduled_followup_runs
        ORDER BY thread_id`,
      [
        { thread_id: "auto", state: "dispatching", error_code: null, attempt_at: now },
        { thread_id: "plan", state: "waiting", error_code: null, attempt_at: null },
        {
          thread_id: "restricted",
          state: "skipped",
          error_code: "settings-changed",
          attempt_at: null,
        },
      ],
    );
    const attemptedPlanThreadId = ThreadId.make("plan-attempted");
    yield* sql`INSERT INTO projection_threads
      (thread_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
      VALUES (${attemptedPlanThreadId}, 'Fixture', ${encodeModelSelection(modelSelection)},
        'full-access', 'plan', ${now}, ${now})`;
    yield* seedScheduledFollowUp(sql, {
      threadId: attemptedPlanThreadId,
      modelSelection,
      createdAt: now,
    });
    yield* sql`UPDATE scheduled_followup_runs
      SET state = 'dispatching', attempt_at = ${now}
      WHERE thread_id = ${attemptedPlanThreadId}`;
    yield* runMigrations({ toMigrationInclusive: 111 });
    assert.deepEqual(
      yield* sql`SELECT thread_id, runtime_mode, interaction_mode, updated_at
        FROM projection_threads WHERE thread_id IN ('plan', ${attemptedPlanThreadId})
        ORDER BY thread_id`,
      [
        {
          thread_id: "plan",
          runtime_mode: "full-access",
          interaction_mode: "default",
          updated_at: now,
        },
        {
          thread_id: attemptedPlanThreadId,
          runtime_mode: "full-access",
          interaction_mode: "default",
          updated_at: now,
        },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT state, revision, permission_ceiling, next_run_at
        FROM scheduled_followups WHERE thread_id IN ('plan', ${attemptedPlanThreadId})
        ORDER BY thread_id`,
      [
        {
          state: "needs_attention",
          revision: 2,
          permission_ceiling: "full-access",
          next_run_at: null,
        },
        {
          state: "needs_attention",
          revision: 2,
          permission_ceiling: "full-access",
          next_run_at: null,
        },
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT thread_id, state, error_code, attempt_at FROM scheduled_followup_runs
        WHERE thread_id IN ('plan', ${attemptedPlanThreadId}) ORDER BY thread_id`,
      [
        { thread_id: "plan", state: "skipped", error_code: "settings-changed", attempt_at: null },
        {
          thread_id: attemptedPlanThreadId,
          state: "dispatching",
          error_code: null,
          attempt_at: now,
        },
      ],
    );
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect("112: recognizes valid saved desktop sign-ins without changing other grants", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 111 });
    const issued = "2026-01-01T00:00:00.000Z";
    const active = "2199-02-01T00:00:00.000Z";
    const electron = "Mozilla/5.0 Electron/42.0";
    yield* sql`
      INSERT INTO auth_sessions (
        session_id, subject, role, method, issued_at, expires_at,
        client_user_agent, client_device_type, revoked_at
      ) VALUES
        ('saved', 'one-time-token', 'client', 'bearer-session-token',
          ${issued}, ${active}, ${electron}, 'desktop', NULL),
        ('cookie', 'admin-password', 'owner', 'browser-session-cookie',
          ${issued}, ${active}, ${electron}, 'desktop', NULL),
        ('cli', 'admin-password', 'owner', 'bearer-session-token',
          ${issued}, ${active}, NULL, 'bot', NULL),
        ('relay', 'relay-pairing', 'client', 'bearer-session-token',
          ${issued}, ${active}, ${electron}, 'desktop', NULL),
        ('expired', 'one-time-token', 'client', 'bearer-session-token',
          ${issued}, ${issued}, ${electron}, 'desktop', NULL),
        ('revoked', 'one-time-token', 'client', 'bearer-session-token',
          ${issued}, ${active}, ${electron}, 'desktop', ${issued})
    `;
    expect(yield* runMigrations({ toMigrationInclusive: 112 })).toEqual([
      [112, "RememberedAuthSessions"],
    ]);
    expect(
      yield* sql`SELECT session_id, expires_at FROM auth_sessions WHERE renewable = 1`,
    ).toEqual([{ session_id: "saved", expires_at: active }]);
    expect(yield* runMigrations({ toMigrationInclusive: 112 })).toEqual([]);
  }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "114: creates multi-daemon active runtime tables and backfills singleton generations",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 113 });

      yield* sql`INSERT INTO scheduling_session_runtime (singleton, generation) VALUES (1, 'sched-legacy-gen')`;
      yield* sql`INSERT INTO visualization_session_runtime (singleton, generation) VALUES (1, 'viz-legacy-gen')`;

      expect(yield* runMigrations({ toMigrationInclusive: 114 })).toEqual([
        [114, "MultiDaemonSessionRuntimes"],
      ]);

      expect(
        yield* sql`SELECT generation, daemon_id FROM scheduling_session_active_runtimes`,
      ).toEqual([{ generation: "sched-legacy-gen", daemon_id: null }]);
      expect(
        yield* sql`SELECT generation, daemon_id FROM visualization_session_active_runtimes`,
      ).toEqual([{ generation: "viz-legacy-gen", daemon_id: null }]);

      // Idempotent re-run produces no further migrations.
      expect(yield* runMigrations({ toMigrationInclusive: 114 })).toEqual([]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);

it.effect(
  "110..latest: upgrades surviving chats while skipping interrupted hard-deleted chats across all remaining migrations",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 109 });
      const now = "2026-11-25T00:00:00.000Z";
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "fixture",
      };

      const seedChat = (
        id: string,
        runtimeMode: "approval-required" | "auto-accept-edits" | "full-access",
        interactionMode: string,
        withUnnumberedTurn = false,
      ) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(id);
          yield* sql`INSERT INTO projection_threads
            (thread_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
            VALUES (${threadId}, ${id}, ${encodeModelSelection(modelSelection)}, ${runtimeMode},
              ${interactionMode}, ${now}, ${now})`;
          yield* seedScheduledFollowUp(sql, {
            threadId,
            modelSelection,
            runtimeMode,
            createdAt: now,
          });
          if (withUnnumberedTurn) {
            yield* sql`INSERT INTO projection_turns
              (thread_id, turn_id, state, requested_at, checkpoint_files_json)
              VALUES (${threadId}, 'turn-1', 'completed', ${now}, '[]')`;
          }
        });

      yield* seedChat("retired-restricted", "approval-required", "default", true);
      yield* seedChat("retired-auto", "full-access", "auto", true);
      yield* seedChat("retired-plan", "full-access", "plan", false);
      yield* seedChat("surviving-restricted", "approval-required", "default", true);
      yield* seedChat("surviving-auto", "full-access", "auto", false);
      yield* seedChat("surviving-plan", "full-access", "plan", false);

      // Simulate an interrupted permanent delete: tombstones exist while residual
      // projection/schedule/turn rows are still present.
      for (const retiredId of ["retired-restricted", "retired-auto", "retired-plan"]) {
        yield* sql`INSERT INTO hard_deleted_threads (thread_id, deleted_at) VALUES (${retiredId}, ${now})`;
      }

      // Run ALL remaining migrations to the end, not only 110.
      const executed = yield* runMigrations();
      expect(executed.map(([id]) => id)).toContain(110);
      expect(executed.map(([id]) => id)).toContain(111);
      expect(executed.map(([id]) => id)).toContain(116);
      expect(executed.map(([id]) => id)).toContain(121);
      expect(executed.map(([id]) => id)).toContain(126);

      // Surviving chats are converted to full-access/default; retired chats are untouched.
      assert.deepEqual(
        yield* sql`SELECT thread_id, runtime_mode, interaction_mode
          FROM projection_threads ORDER BY thread_id`,
        [
          {
            thread_id: "retired-auto",
            runtime_mode: "full-access",
            interaction_mode: "auto",
          },
          {
            thread_id: "retired-plan",
            runtime_mode: "full-access",
            interaction_mode: "plan",
          },
          {
            thread_id: "retired-restricted",
            runtime_mode: "approval-required",
            interaction_mode: "default",
          },
          {
            thread_id: "surviving-auto",
            runtime_mode: "full-access",
            interaction_mode: "default",
          },
          {
            thread_id: "surviving-plan",
            runtime_mode: "full-access",
            interaction_mode: "default",
          },
          {
            thread_id: "surviving-restricted",
            runtime_mode: "full-access",
            interaction_mode: "default",
          },
        ],
      );

      // Surviving schedules require fresh approval and waiting runs are skipped;
      // retired chats' residual schedule/run rows are left untouched.
      assert.deepEqual(
        yield* sql`SELECT thread_id, state, revision FROM scheduled_followups ORDER BY thread_id`,
        [
          { thread_id: "retired-auto", state: "active", revision: 1 },
          { thread_id: "retired-plan", state: "active", revision: 1 },
          { thread_id: "retired-restricted", state: "active", revision: 1 },
          { thread_id: "surviving-auto", state: "needs_attention", revision: 2 },
          { thread_id: "surviving-plan", state: "needs_attention", revision: 2 },
          { thread_id: "surviving-restricted", state: "needs_attention", revision: 2 },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT thread_id, state, error_code FROM scheduled_followup_runs ORDER BY thread_id`,
        [
          { thread_id: "retired-auto", state: "waiting", error_code: null },
          { thread_id: "retired-plan", state: "waiting", error_code: null },
          { thread_id: "retired-restricted", state: "waiting", error_code: null },
          { thread_id: "surviving-auto", state: "skipped", error_code: "settings-changed" },
          { thread_id: "surviving-plan", state: "skipped", error_code: "settings-changed" },
          { thread_id: "surviving-restricted", state: "skipped", error_code: "settings-changed" },
        ],
      );

      // Migration 116 read-state backfill skips retired threads; 121 skips retired turns.
      assert.deepEqual(
        yield* sql`SELECT thread_id FROM projection_thread_read_state ORDER BY thread_id`,
        [
          { thread_id: "surviving-auto" },
          { thread_id: "surviving-plan" },
          { thread_id: "surviving-restricted" },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT thread_id, checkpoint_turn_count FROM projection_turns ORDER BY thread_id`,
        [
          { thread_id: "retired-auto", checkpoint_turn_count: null },
          { thread_id: "retired-restricted", checkpoint_turn_count: null },
          { thread_id: "surviving-restricted", checkpoint_turn_count: 1 },
        ],
      );

      // The 065 hard-delete trigger must remain fully intact.
      const blocked = yield* Effect.exit(
        sql`UPDATE projection_threads SET runtime_mode = 'full-access'
          WHERE thread_id = 'retired-restricted'`,
      );
      expect(blocked._tag).toBe("Failure");
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
