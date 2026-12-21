import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe } from "vitest";
import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";
import liveWork from "./092_LiveWork.ts";
import { chatImageSchema } from "./097_ChatImages.ts";
import codexAutoCompactRequest from "./098_CodexAutoCompactRequest.ts";

// Preserve deliberately malformed/historical fixture values and exact native JSON bytes;
// this codec does not replace production admission or grant received-data authority.
const encodeFixtureJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Qualify these historical collision/reconciliation paths through migration 99.
// Later feature tables are independent of this schema/ledger contract.

describe("097_ChatImages", () => {
  for (const history of ["upstream-95", "local-93", "local-96", "upstream-96"] as const) {
    const legacyImages = history === "local-93" || history === "local-96";
    it.effect(`preserves the ${history} ledger and owned bytes while installing both schemas`, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations({
          toMigrationInclusive: history === "local-93" ? 92 : history === "upstream-96" ? 96 : 95,
        });
        if (legacyImages) {
          yield* chatImageSchema;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
              VALUES (${history === "local-93" ? 93 : 96}, 'ChatImages')`;
          yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
            VALUES ('image-owner', NULL, 'Owned fixture', '2026-10-12', '2026-10-12')`;
          yield* sql`INSERT INTO projection_thread_messages
            (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
            VALUES ('image-message', 'image-owner', 'assistant', 'fixture', 0, '2026-10-12', '2026-10-12')`;
          yield* sql`INSERT INTO chat_image_assets (digest, bytes, metadata_json)
            VALUES ('fixture-digest', ${new Uint8Array([1, 2, 3])}, '{}')`;
          yield* sql`INSERT INTO chat_message_images (thread_id, message_id, source, digest)
            VALUES ('image-owner', 'image-message', '/fixture.png', 'fixture-digest')`;
          assert.deepEqual(
            yield* sql`SELECT name FROM sqlite_master
            WHERE name = 'idx_projection_recovery_presentation_owner_order'`,
            history === "local-93"
              ? []
              : [{ name: "idx_projection_recovery_presentation_owner_order" }],
          );
        }
        if (history === "upstream-96") {
          yield* sql`INSERT INTO visualization_session_runtime VALUES (1, 'fixture-generation')`;
        }
        const ledgerBefore =
          yield* sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
        const before = legacyImages ? yield* sql`SELECT * FROM chat_image_assets` : [];
        assert.deepEqual(
          yield* runMigrations({ toMigrationInclusive: 99 }),
          history === "local-93"
            ? [
                [94, "CodexContextWindowOverride"],
                [95, "ProviderActivityDiagnostics"],
                [96, "GeneratedVisualizations"],
                [97, "ChatImages"],
                [98, "ReportedUsageCosts"],
                [99, "UsageAndCompactionReconciliation"],
              ]
            : history === "upstream-95"
              ? [
                  [96, "GeneratedVisualizations"],
                  [97, "ChatImages"],
                  [98, "ReportedUsageCosts"],
                  [99, "UsageAndCompactionReconciliation"],
                ]
              : [
                  [97, "ChatImages"],
                  [98, "ReportedUsageCosts"],
                  [99, "UsageAndCompactionReconciliation"],
                ],
        );
        assert.deepEqual(
          yield* sql`SELECT migration_id, name FROM effect_sql_migrations
              WHERE migration_id <= ${history === "local-93" ? 93 : history === "upstream-95" ? 95 : 96}
              ORDER BY migration_id`,
          ledgerBefore,
        );
        assert.deepEqual(
          yield* sql`SELECT name FROM sqlite_master
          WHERE name = 'idx_projection_recovery_presentation_owner_order'`,
          [{ name: "idx_projection_recovery_presentation_owner_order" }],
        );
        assert.deepEqual(yield* sql`SELECT * FROM chat_image_assets`, before);
        assert.deepEqual(
          yield* sql`SELECT * FROM visualization_session_runtime`,
          history === "upstream-96" ? [{ singleton: 1, generation: "fixture-generation" }] : [],
        );
        if (legacyImages) {
          assert.deepEqual(yield* sql`SELECT source, digest FROM chat_message_images`, [
            { source: "/fixture.png", digest: "fixture-digest" },
          ]);
          yield* sql`DELETE FROM projection_thread_messages WHERE message_id = 'image-message'`;
          assert.deepEqual(yield* sql`SELECT * FROM chat_image_assets`, []);
        }
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 99 }), []);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
    );
  }
});

describe("092_LiveWork", () => {
  const at = "2026-10-10T00:00:00.000Z";
  const runtimeId = "10000000-0000-4000-8000-000000000001";
  const workflowIdentity = `sha256:workflow:${"a".repeat(64)}`;

  const assertWorkflowRetention = (sql: SqlClient.SqlClient) =>
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
        VALUES ('workflow-092', NULL, 'Migration fixture', ${at}, ${at})
      `;
      yield* sql`
        INSERT INTO projection_thread_activities(
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at, sequence
        ) VALUES (
          'workflow-092-start', 'workflow-092', 'turn-092', 'info', 'task.started', 'Workflow',
          ${encodeFixtureJson({
            taskId: "native-root",
            workflow: { runtimeId, providerInstanceId: "claude-account" },
            workflowRetentionId: workflowIdentity,
          })}, ${at}, 1
        )
      `;
      assert.deepEqual(
        yield* sql<{ childId: string }>`
          SELECT child_id AS "childId" FROM projection_subagent_lifecycle_sources
          WHERE activity_id = 'workflow-092-start'
        `,
        [{ childId: workflowIdentity }],
      );
    });

  it.effect("adds live work after the upstream migrations and preserves workflow retention", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 91 });
      const ran = yield* runMigrations({ toMigrationInclusive: 99 });
      assert.deepEqual(ran, [
        [92, "LiveWork"],
        [93, "RecoveryPresentationIndex"],
        [94, "CodexContextWindowOverride"],
        [95, "ProviderActivityDiagnostics"],
        [96, "GeneratedVisualizations"],
        [97, "ChatImages"],
        [98, "ReportedUsageCosts"],
        [99, "UsageAndCompactionReconciliation"],
      ]);
      assert.deepEqual(
        yield* sql<{ name: string }>`
          SELECT name FROM effect_sql_migrations WHERE migration_id IN (90, 91, 92, 93, 94, 95, 96, 97, 98, 99)
          ORDER BY migration_id
        `,
        [
          { name: "WorkflowLifecycleRetention" },
          { name: "CodexTransientRecoveryIntents" },
          { name: "LiveWork" },
          { name: "RecoveryPresentationIndex" },
          { name: "CodexContextWindowOverride" },
          { name: "ProviderActivityDiagnostics" },
          { name: "GeneratedVisualizations" },
          { name: "ChatImages" },
          { name: "ReportedUsageCosts" },
          { name: "UsageAndCompactionReconciliation" },
        ],
      );
      assert.deepEqual(yield* sql`SELECT * FROM projection_live_work`, []);
      yield* assertWorkflowRetention(sql);
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 99 }), []);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("repairs the local id collision without changing the ledger or existing work", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 89 });
      // Materialize the same table as the former local id 90, then record that
      // exact legacy name. No real application database participates here.
      yield* liveWork;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (90, 'LiveWork')`;
      yield* sql`
        INSERT INTO projection_live_work(
          thread_id, runtime_id, turn_id, lane, work_id, is_agent, active,
          sequence, created_at, activity_id
        ) VALUES ('local-thread', ${runtimeId}, 'local-turn', 'task', 'local-work', 0, 0,
          42, ${at}, 'local-terminal')
      `;
      const before = yield* sql`SELECT * FROM projection_live_work`;
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 99 }), [
        [91, "CodexTransientRecoveryIntents"],
        [92, "LiveWork"],
        [93, "RecoveryPresentationIndex"],
        [94, "CodexContextWindowOverride"],
        [95, "ProviderActivityDiagnostics"],
        [96, "GeneratedVisualizations"],
        [97, "ChatImages"],
        [98, "ReportedUsageCosts"],
        [99, "UsageAndCompactionReconciliation"],
      ]);
      assert.deepEqual(yield* sql`SELECT * FROM projection_live_work`, before);
      assert.deepEqual(
        yield* sql<{
          name: string;
        }>`SELECT name FROM effect_sql_migrations WHERE migration_id = 90`,
        [{ name: "LiveWork" }],
      );
      yield* assertWorkflowRetention(sql);
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 92 }), []);
      assert.deepEqual(yield* sql`SELECT * FROM projection_live_work`, before);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
});

describe("099_UsageAndCompactionReconciliation", () => {
  for (const lineage of ["fresh", "ReportedUsageCosts", "CodexAutoCompactRequest"] as const) {
    it.effect(`upgrades ${lineage} without rewriting history or measured usage`, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 97 });
        yield* sql`INSERT INTO usage_stats_token_breakdown_days
          (day, provider_driver, model, output_tokens)
          VALUES ('2026-10-15', 'codex', 'fixture', 123)`;
        yield* sql`INSERT INTO projection_thread_sessions
          (thread_id, status, provider_name, provider_instance_id, runtime_mode, updated_at)
          VALUES ('merge-fixture', 'ready', 'codex', 'codex', 'full-access', '2026-10-15T00:00:00.000Z')`;
        if (lineage === "ReportedUsageCosts") {
          yield* runMigrations({ toMigrationInclusive: 98 });
          yield* sql`UPDATE usage_stats_token_breakdown_days
            SET reported_cost_json = '{"fixture":"0.0123"}'`;
        } else if (lineage === "CodexAutoCompactRequest") {
          yield* codexAutoCompactRequest;
          yield* sql`INSERT INTO effect_sql_migrations(migration_id, name)
            VALUES (98, 'CodexAutoCompactRequest')`;
          yield* sql`UPDATE projection_thread_sessions
            SET codex_auto_compact_token_limit = 450000, codex_auto_compact_token_limit_known = 1`;
        }
        const ledger = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        const objects = yield* sql`SELECT name, type, sql FROM sqlite_schema
          WHERE type IN ('index', 'trigger') ORDER BY name`;
        yield* runMigrations({ toMigrationInclusive: 99 });
        assert.deepEqual(
          yield* sql`SELECT * FROM effect_sql_migrations
            WHERE migration_id <= ${lineage === "fresh" ? 97 : 98} ORDER BY migration_id`,
          ledger,
        );
        assert.deepEqual(
          yield* sql`SELECT output_tokens, reported_cost_json FROM usage_stats_token_breakdown_days`,
          [
            {
              output_tokens: 123,
              reported_cost_json: lineage === "ReportedUsageCosts" ? '{"fixture":"0.0123"}' : null,
            },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT codex_auto_compact_token_limit AS value,
            codex_auto_compact_token_limit_known AS known FROM projection_thread_sessions`,
          [
            {
              value: lineage === "CodexAutoCompactRequest" ? 450000 : null,
              known: lineage === "CodexAutoCompactRequest" ? 1 : 0,
            },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT name, type, sql FROM sqlite_schema
          WHERE type IN ('index', 'trigger') ORDER BY name`,
          objects,
        );
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 99 }), []);
        assert.deepEqual(yield* sql`PRAGMA foreign_key_check`, []);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
    );
  }

  it.effect("refuses unknown migration identity without recording successful reconciliation", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 97 });
      yield* sql`INSERT INTO effect_sql_migrations(migration_id, name) VALUES (98, 'UnknownFixture')`;
      const result = yield* Effect.exit(runMigrations({ toMigrationInclusive: 99 }));
      assert.equal(result._tag, "Failure");
      assert.deepEqual(yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id = 99`, []);
      const columns = yield* sql<{
        name: string;
      }>`PRAGMA table_info(usage_stats_token_breakdown_days)`;
      assert.equal(
        columns.some((column) => column.name === "reported_cost_json"),
        false,
      );
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
});
