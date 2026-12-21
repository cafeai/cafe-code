import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";
import Migration0072 from "./072_CodexSteerControlBarrierLedger.ts";
import Migration0077 from "./077_RuntimeRecoveryControls.ts";
import Migration0091 from "./091_CodexTransientRecoveryIntents.ts";

// Preserve deliberately malformed/historical fixture values and exact native JSON bytes;
// this codec does not replace production admission or grant received-data authority.
const encodeFixtureJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe("Event ledger sidecar migrations (072, 077, 091)", () => {
  it.effect(
    "072: indexes only authenticated post-migration Stop controls without a history scan",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threadId = "thread-codex-steer-control-ledger";
        const historicalAt = "2026-09-01T01:00:00.000Z";

        yield* runMigrations({ toMigrationInclusive: 71 });
        yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json,
          metadata_json
        ) VALUES (
          'historical-control-before-ledger', 'thread', ${threadId}, 0,
          'thread.turn-interrupt-requested', ${historicalAt}, 'client:historical-control',
          NULL, NULL, 'client', ${encodeFixtureJson({
            threadId,
            turnId: "turn-historical",
            createdAt: historicalAt,
          })}, '{}'
        )
      `;
        const [historical] = yield* sql<{ readonly sequence: number }>`
        SELECT sequence
        FROM orchestration_events
        WHERE event_id = 'historical-control-before-ledger'
      `;
        assert.isDefined(historical);

        // Migration 72 records only a high-water completeness fence. It must
        // never backfill the production event journal during backend startup.
        yield* Migration0072;
        const [state] = yield* sql<{ readonly indexedFromSequence: number }>`
        SELECT indexed_from_sequence AS "indexedFromSequence"
        FROM orchestration_codex_steer_control_barrier_state
        WHERE singleton = 1
      `;
        assert.deepStrictEqual(state, { indexedFromSequence: historical.sequence + 1 });
        const [historicalBarrierCount] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_codex_steer_control_barriers
      `;
        assert.equal(historicalBarrierCount?.count, 0);

        const insertControl = (input: {
          readonly eventId: string;
          readonly streamVersion: number;
          readonly eventType: "thread.turn-interrupt-requested" | "thread.session-stop-requested";
          readonly actorKind: "client" | "server" | "provider";
          readonly occurredAt: string;
          readonly payload: unknown;
        }) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json,
          metadata_json
        ) VALUES (
          ${input.eventId}, 'thread', ${threadId}, ${input.streamVersion}, ${input.eventType},
          ${input.occurredAt}, ${`${input.actorKind}:${input.eventId}`}, NULL, NULL,
          ${input.actorKind}, ${encodeFixtureJson(input.payload)}, '{}'
        )
      `;
        const interruptAt = "2026-09-01T01:00:01.000Z";
        const stopAt = "2026-09-01T01:00:02.000Z";
        yield* insertControl({
          eventId: "indexed-interrupt",
          streamVersion: 1,
          eventType: "thread.turn-interrupt-requested",
          actorKind: "client",
          occurredAt: interruptAt,
          payload: { threadId, turnId: "turn-indexed", createdAt: interruptAt },
        });
        yield* insertControl({
          eventId: "indexed-session-stop",
          streamVersion: 2,
          eventType: "thread.session-stop-requested",
          actorKind: "server",
          occurredAt: stopAt,
          payload: { threadId, createdAt: stopAt },
        });
        yield* insertControl({
          eventId: "forged-provider-interrupt",
          streamVersion: 3,
          eventType: "thread.turn-interrupt-requested",
          actorKind: "provider",
          occurredAt: interruptAt,
          payload: { threadId, turnId: "turn-indexed", createdAt: interruptAt },
        });
        yield* insertControl({
          eventId: "wrong-thread-session-stop",
          streamVersion: 4,
          eventType: "thread.session-stop-requested",
          actorKind: "client",
          occurredAt: stopAt,
          payload: { threadId: "another-thread", createdAt: stopAt },
        });
        yield* insertControl({
          eventId: "wrong-time-interrupt",
          streamVersion: 5,
          eventType: "thread.turn-interrupt-requested",
          actorKind: "client",
          occurredAt: interruptAt,
          payload: {
            threadId,
            turnId: "turn-indexed",
            createdAt: "2026-09-01T00:00:00.000Z",
          },
        });

        const barriers = yield* sql<{
          readonly eventId: string;
          readonly barrierKind: string;
          readonly turnId: string | null;
        }>`
        SELECT
          source.event_id AS "eventId",
          barrier.barrier_kind AS "barrierKind",
          barrier.turn_id AS "turnId"
        FROM orchestration_codex_steer_control_barriers AS barrier
        INNER JOIN orchestration_events AS source
          ON source.sequence = barrier.sequence
        ORDER BY barrier.sequence ASC
      `;
        assert.deepStrictEqual(barriers, [
          {
            eventId: "indexed-interrupt",
            barrierKind: "thread.turn-interrupt-requested",
            turnId: "turn-indexed",
          },
          {
            eventId: "indexed-session-stop",
            barrierKind: "thread.session-stop-requested",
            turnId: null,
          },
        ]);

        const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT barrier.sequence
        FROM orchestration_codex_steer_control_barriers AS barrier
          INDEXED BY idx_codex_steer_control_thread_kind_turn_sequence
        CROSS JOIN orchestration_events AS source
          ON source.sequence = barrier.sequence
        WHERE barrier.thread_id = ${threadId}
          AND barrier.barrier_kind = 'thread.turn-interrupt-requested'
          AND barrier.turn_id = 'turn-indexed'
          AND barrier.sequence > ${historical.sequence}
          AND source.actor_kind IN ('client', 'server')
        LIMIT 1
      `;
        const planText = plan.map((row) => row.detail).join("\n");
        assert.include(planText, "idx_codex_steer_control_thread_kind_turn_sequence");
        assert.match(planText, /source.*INTEGER PRIMARY KEY/);
        assert.notInclude(planText, "idx_orch_events_stream_sequence");
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect(
    "077: records a completeness fence without backfill and indexes only explicit controls",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 76 });
        const threadId = "recovery-control-thread";
        const occurredAt = "2026-09-16T00:00:00.000Z";
        let version = 0;
        const insert = (id: string, eventType: string, actor = "client", extra = {}) => {
          version += 1;
          return sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
          ) VALUES (${id}, 'thread', ${threadId}, ${version}, ${eventType}, ${occurredAt},
            ${`${actor}:${id}`}, NULL, NULL, ${actor}, ${JSON.stringify({
              threadId,
              createdAt: occurredAt,
              messageId: `message-${id}`,
              ...extra,
            })}, '{}')
        `;
        };
        yield* insert("historical-start", "thread.turn-start-requested");
        yield* Migration0077;
        const [state] = yield* sql<{ readonly floor: number }>`
        SELECT indexed_from_sequence AS floor FROM orchestration_runtime_recovery_control_state
      `;
        assert.equal(state?.floor, 2);
        const [empty] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_runtime_recovery_controls
      `;
        assert.equal(empty?.count, 0);
        yield* insert("start", "thread.turn-start-requested");
        yield* insert("stop", "thread.session-stop-requested");
        yield* insert("synthetic-runtime", "thread.turn-start-requested", "server", {
          runtimeRecovery: {},
        });
        yield* insert("synthetic-steer", "thread.turn-start-requested", "server", {
          terminalSteerRecovery: {},
        });
        yield* insert("provider-forgery", "thread.turn-start-requested", "provider");
        yield* insert("wrong-thread", "thread.turn-start-requested", "client", {
          threadId: "other",
        });
        yield* insert("wrong-time", "thread.turn-start-requested", "client", {
          createdAt: "2026-09-15T00:00:00.000Z",
        });
        yield* insert("steer", "thread.turn-steer-requested");
        yield* insert("interrupt", "thread.turn-interrupt-requested", "client", { turnId: "turn" });
        yield* insert("title", "thread.meta-updated", "server", { title: "Automatic title" });
        yield* insert("settings", "thread.meta-updated", "client", { branch: "new-branch" });
        const rows = yield* sql<{ readonly id: string }>`
        SELECT event.event_id AS id FROM orchestration_runtime_recovery_controls AS control
        JOIN orchestration_events AS event ON event.sequence = control.sequence
        ORDER BY control.sequence
      `;
        assert.deepStrictEqual(
          rows.map((row) => row.id),
          ["start", "stop", "steer", "interrupt", "settings"],
        );
        const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT sequence, event_type FROM orchestration_runtime_recovery_controls
          INDEXED BY idx_runtime_recovery_controls_thread_sequence
        WHERE thread_id = ${threadId} AND sequence <= 1000 ORDER BY sequence DESC LIMIT 64
      `;
        assert.include(
          plan.map((row) => row.detail).join("\n"),
          "idx_runtime_recovery_controls_thread_sequence",
        );
        assert.notInclude(plan.map((row) => row.detail).join("\n"), "TEMP B-TREE");
        // Re-entry is idempotent and cannot advance the completeness boundary.
        yield* Migration0077;
        const [again] = yield* sql<{ readonly floor: number }>`
        SELECT indexed_from_sequence AS floor FROM orchestration_runtime_recovery_control_state
      `;
        assert.equal(again?.floor, state?.floor);
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect("091: does not backfill and indexes only exact new server transient intents", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 90 });
      let version = 0;
      const insert = (actor: string, payload: object) => {
        version += 1;
        return sql`
        INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
        VALUES (${`intent-${version}`}, 'thread', 'thread', ${version}, 'thread.turn-start-requested',
          '2026-10-10T00:00:00.000Z', ${`command-${version}`}, NULL, NULL, ${actor}, ${JSON.stringify(payload)}, '{}')
      `;
      };
      const payload = { threadId: "thread", runtimeRecovery: { codexTransientFailure: {} } };
      yield* insert("server", payload);
      yield* Migration0091;
      assert.deepStrictEqual(
        yield* sql`SELECT sequence FROM orchestration_codex_transient_recovery_intents`,
        [],
      );
      yield* insert("client", payload);
      yield* insert("provider", payload);
      yield* insert("server", { ...payload, threadId: "peer" });
      yield* insert("server", { threadId: "thread", runtimeRecovery: {} });
      yield* insert("server", payload);
      assert.deepStrictEqual(
        yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM orchestration_codex_transient_recovery_intents`,
        [{ sequence: 6 }],
      );
      const plan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN SELECT sequence FROM orchestration_codex_transient_recovery_intents
        INDEXED BY idx_codex_transient_recovery_intents_thread_sequence
      WHERE thread_id = 'thread' ORDER BY sequence DESC LIMIT 1
    `;
      assert.include(
        plan.map((row) => row.detail).join("\n"),
        "idx_codex_transient_recovery_intents_thread_sequence",
      );
      assert.notInclude(plan.map((row) => row.detail).join("\n"), "TEMP B-TREE");
      yield* Migration0091;
      assert.deepStrictEqual(
        yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM orchestration_codex_transient_recovery_intents`,
        [{ sequence: 6 }],
      );
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );

  it.effect(
    "091: indexes only new exact server failure markers and keeps intent-only lookups indexed",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const [latest] = yield* sql<{ readonly version: number }>`
      SELECT COALESCE(MAX(stream_version), 0) AS version FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = 'failure-thread'`;
        let version = latest?.version ?? 0;
        const insert = (actor: string, payload: object) => {
          version += 1;
          return sql`
        INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
        VALUES (${`failure-${version}`}, 'thread', 'failure-thread', ${version}, 'thread.activity-appended',
          '2026-10-10T00:00:00.000Z', ${`failure-command-${version}`}, NULL, NULL, ${actor}, ${JSON.stringify(payload)}, '{}')
      `;
        };
        const activity = {
          kind: "runtime.warning",
          turnId: "failed-root",
          payload: { recovery: "codex-transient-root-failed" },
        };
        yield* insert("provider", { threadId: "failure-thread", activity });
        yield* insert("client", { threadId: "failure-thread", activity });
        yield* insert("server", { threadId: "foreign-thread", activity });
        yield* insert("server", {
          threadId: "failure-thread",
          activity: { ...activity, turnId: null },
        });
        yield* insert("server", {
          threadId: "failure-thread",
          activity: { ...activity, kind: "runtime.error" },
        });
        yield* insert("server", { threadId: "failure-thread", activity });
        const rows = yield* sql<{ readonly sourceKind: string }>`
      SELECT source_kind AS "sourceKind" FROM orchestration_codex_transient_recovery_intents
      WHERE thread_id = 'failure-thread'`;
        assert.deepStrictEqual(rows, [{ sourceKind: "failure" }]);
        const plan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN SELECT sequence FROM orchestration_codex_transient_recovery_intents
        INDEXED BY idx_codex_transient_recovery_intents_thread_kind_sequence
      WHERE thread_id = 'failure-thread' AND source_kind = 'intent' ORDER BY sequence DESC LIMIT 1`;
        assert.include(
          plan.map((row) => row.detail).join("\n"),
          "idx_codex_transient_recovery_intents_thread_kind_sequence",
        );
        assert.notInclude(plan.map((row) => row.detail).join("\n"), "TEMP B-TREE");
      }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
  );
});
