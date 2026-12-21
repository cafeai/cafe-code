import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestSqliteClient from "../TestSqliteClient.ts";
import { runMigrations } from "../Migrations.ts";

describe("Session policy constraint migrations (081, 094, 098)", () => {
  it.effect(
    "094: preserves legacy unknown policy and all prior rows, while fencing exact requested/materialized integers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 93 });
        yield* sql`INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
      VALUES ('legacy', NULL, 'Legacy', '2026-10-12T00:00:00.000Z', '2026-10-12T00:00:00.000Z')`;
        yield* sql`INSERT INTO projection_thread_sessions(thread_id, status, provider_name, provider_instance_id, runtime_mode, active_turn_id, last_error, updated_at)
      VALUES ('legacy', 'ready', 'codex', 'codex', 'approval-required', NULL, NULL, '2026-10-12T00:00:00.000Z')`;
        const objects =
          yield* sql`SELECT name, type, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') ORDER BY name`;
        let eventVersion = 0;
        const appendContextEdit = (id: string, extra: object, actor = "client") => {
          eventVersion += 1;
          return sql`INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
        VALUES (${id}, 'thread', 'legacy', ${eventVersion}, 'thread.meta-updated', '2026-10-12T00:00:00.000Z', ${id}, NULL, NULL, ${actor}, ${JSON.stringify({ threadId: "legacy", ...extra })}, '{}')`;
        };
        yield* appendContextEdit("historical-context", { codexContextWindowOverride: 500_000 });
        yield* runMigrations({ toMigrationInclusive: 94 });
        for (const table of ["projection_threads", "projection_thread_sessions"] as const) {
          assert.deepEqual(
            yield* sql.unsafe(
              `SELECT thread_id, codex_context_window_override, codex_context_window_override_known FROM ${table}`,
            ),
            [
              {
                thread_id: "legacy",
                codex_context_window_override: null,
                codex_context_window_override_known: 0,
              },
            ],
          );
          // Only fixed source-owned table names are interpolated; values stay bound.
          for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            assert.equal(
              (yield* Effect.result(
                sql.unsafe(
                  `UPDATE ${table} SET codex_context_window_override = ?, codex_context_window_override_known = 1`,
                  [value],
                ),
              ))._tag,
              "Failure",
            );
          }
          assert.equal(
            (yield* Effect.result(
              sql.unsafe(
                `UPDATE ${table} SET codex_context_window_override = 500000, codex_context_window_override_known = 0`,
              ),
            ))._tag,
            "Failure",
          );
          yield* sql.unsafe(
            `UPDATE ${table} SET codex_context_window_override = 500000, codex_context_window_override_known = 1`,
          );
          yield* sql.unsafe(
            `UPDATE ${table} SET codex_context_window_override = NULL, codex_context_window_override_known = 1`,
          );
          assert.deepEqual(
            yield* sql.unsafe(
              `SELECT codex_context_window_override, codex_context_window_override_known FROM ${table}`,
            ),
            [{ codex_context_window_override: null, codex_context_window_override_known: 1 }],
          );
        }
        // All previous indexes/triggers remain byte-for-byte unchanged. Only the
        // narrow prospective context-edit recovery-control trigger is added.
        assert.deepEqual(
          yield* sql`SELECT name, type, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND name <> 'trg_codex_context_window_recovery_control' ORDER BY name`,
          objects,
        );
        yield* appendContextEdit("numeric-context", { codexContextWindowOverride: 500_000 });
        yield* appendContextEdit("reset-context", { codexContextWindowOverride: null });
        yield* appendContextEdit("foreign-context", {
          threadId: "other",
          codexContextWindowOverride: 500_000,
        });
        yield* appendContextEdit(
          "provider-forgery",
          { codexContextWindowOverride: 500_000 },
          "provider",
        );
        yield* appendContextEdit("title-only", { title: "No configuration change" }, "server");
        assert.deepEqual(
          yield* sql`SELECT event.event_id FROM orchestration_runtime_recovery_controls AS control JOIN orchestration_events AS event ON event.sequence = control.sequence ORDER BY control.sequence`,
          [{ event_id: "numeric-context" }, { event_id: "reset-context" }],
        );
        assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect(
    "081: retains legacy parent/session rows, indexes and child admission while adding unknown policy",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 80 });
        yield* sql`INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
      VALUES ('legacy', NULL, 'Legacy', '2026-10-03T00:00:00.000Z', '2026-10-03T00:00:00.000Z')`;
        yield* sql`INSERT INTO projection_thread_sessions(thread_id, status, provider_name, provider_instance_id, runtime_mode, active_turn_id, last_error, updated_at)
      VALUES ('legacy', 'ready', 'codex', 'codex', 'approval-required', NULL, NULL, '2026-10-03T00:00:00.000Z')`;
        yield* sql`INSERT INTO attachment_content_commitments VALUES ('retained', 'legacy', ${"a".repeat(64)}, 64)`;
        const schema =
          yield* sql`SELECT name, type, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') ORDER BY name`;
        const children = yield* sql`SELECT * FROM attachment_content_commitments`;
        // Keep this migration's schema-only assertion scoped to migration 081.
        // Later migrations intentionally add their own indexes and triggers.
        yield* runMigrations({ toMigrationInclusive: 81 });
        assert.deepEqual(
          yield* sql`SELECT thread_id, title, subagent_limits_json FROM projection_threads`,
          [{ thread_id: "legacy", title: "Legacy", subagent_limits_json: null }],
        );
        assert.deepEqual(
          yield* sql`SELECT thread_id, max_concurrent_subagents, max_concurrent_subagents_known FROM projection_thread_sessions`,
          [
            {
              thread_id: "legacy",
              max_concurrent_subagents: null,
              max_concurrent_subagents_known: 0,
            },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT name, type, sql FROM sqlite_schema WHERE type IN ('index', 'trigger') ORDER BY name`,
          schema,
        );
        assert.deepEqual(yield* sql`SELECT * FROM attachment_content_commitments`, children);
        assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
        for (const invalid of [0, -1, 1.5, 65]) {
          assert.equal(
            (yield* Effect.result(
              sql`UPDATE projection_thread_sessions SET max_concurrent_subagents = ${invalid}, max_concurrent_subagents_known = 1 WHERE thread_id = 'legacy'`,
            ))._tag,
            "Failure",
          );
        }
        assert.equal(
          (yield* Effect.result(
            sql`UPDATE projection_thread_sessions SET max_concurrent_subagents = 4, max_concurrent_subagents_known = 0 WHERE thread_id = 'legacy'`,
          ))._tag,
          "Failure",
        );
        yield* sql`UPDATE projection_thread_sessions SET max_concurrent_subagents = 4, max_concurrent_subagents_known = 1 WHERE thread_id = 'legacy'`;
        yield* sql`UPDATE projection_thread_sessions SET max_concurrent_subagents = NULL, max_concurrent_subagents_known = 1 WHERE thread_id = 'legacy'`;
        assert.deepEqual(
          yield* sql`SELECT max_concurrent_subagents_known FROM projection_thread_sessions`,
          [{ max_concurrent_subagents_known: 1 }],
        );
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect(
    "098: keeps historical context pairing unknown and preserves prior rows and schema objects",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 97 });
        yield* sql`INSERT INTO projection_thread_sessions(thread_id, status, provider_name,
        provider_instance_id, runtime_mode, active_turn_id, last_error, updated_at,
        codex_context_window_override, codex_context_window_override_known)
        VALUES ('legacy-pairing', 'ready', 'codex', 'codex', 'full-access', NULL, NULL,
          '2026-10-14T00:00:00.000Z', 800000, 1)`;
        const before = yield* sql`SELECT * FROM projection_thread_sessions`;
        const objects = yield* sql`SELECT name, type, sql FROM sqlite_schema
        WHERE type IN ('index', 'trigger') ORDER BY name`;
        yield* runMigrations({ toMigrationInclusive: 99 });
        const rows = yield* sql`SELECT * FROM projection_thread_sessions`;
        assert.equal(rows.length, 1);
        const {
          codex_auto_compact_token_limit: value,
          codex_auto_compact_token_limit_known: known,
          ...retained
        } = rows[0]!;
        assert.equal(value, null);
        assert.equal(known, 0);
        assert.deepEqual(retained, before[0]);
        assert.deepEqual(
          yield* sql`SELECT name, type, sql FROM sqlite_schema
        WHERE type IN ('index', 'trigger') ORDER BY name`,
          objects,
        );
        for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
          assert.equal(
            (yield* Effect.result(sql`UPDATE projection_thread_sessions
          SET codex_auto_compact_token_limit = ${invalid}, codex_auto_compact_token_limit_known = 1`))
              ._tag,
            "Failure",
          );
        assert.equal(
          (yield* Effect.result(sql`UPDATE projection_thread_sessions
        SET codex_auto_compact_token_limit = 800000, codex_auto_compact_token_limit_known = 0`))
            ._tag,
          "Failure",
        );
        for (const valid of [1, 800_000, Number.MAX_SAFE_INTEGER, null]) {
          yield* sql`UPDATE projection_thread_sessions SET codex_auto_compact_token_limit = ${valid},
          codex_auto_compact_token_limit_known = 1`;
          assert.deepEqual(
            yield* sql`SELECT codex_auto_compact_token_limit AS value,
          codex_auto_compact_token_limit_known AS known FROM projection_thread_sessions`,
            [{ value: valid, known: 1 }],
          );
        }
        assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
});
