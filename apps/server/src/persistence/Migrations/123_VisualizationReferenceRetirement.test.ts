import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const makeReferenceJson = (artifactId: string, revisionId: string) =>
  encodeJson({
    version: 1,
    purpose: "generated-visualization",
    artifactId,
    revisionId,
    title: "Chart " + revisionId,
    width: 960,
    height: 640,
  });

it.effect(
  "preserves unrelated unreferenced ready visualizations and accounting across upgrade to 123 while retiring deleted thread rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 122 });

      const createdAt = "2026-12-14T00:00:00.000Z";
      const deletedAt = "2026-12-14T00:05:00.000Z";
      const expiresAt = 1_797_292_800_000;

      const seedArtifact = (input: {
        readonly revisionId: string;
        readonly artifactId: string;
        readonly threadId: string;
        readonly requestId: string;
        readonly byteLength: number;
        readonly state: "pending" | "ready";
      }) => {
        const referenceJson = makeReferenceJson(input.artifactId, input.revisionId);
        const diagnosticsJson = encodeJson({
          version: 1,
          artifactId: input.artifactId,
          revisionId: input.revisionId,
          records: [],
          truncated: false,
        });
        return sql`
          INSERT INTO visualization_artifacts (
            revision_id, artifact_id, kind, thread_id, provider_instance_id,
            session_generation, request_id, input_sha256, manifest_sha256, content_sha256,
            source, assets_json, reference_json, diagnostics_json, private_json,
            byte_length, state, created_at
          ) VALUES (
            ${input.revisionId}, ${input.artifactId}, 'generated-visualization',
            ${input.threadId}, 'codex_fixture', 'gen-1', ${input.requestId},
            ${"1".repeat(64)}, ${"2".repeat(64)}, ${"3".repeat(64)},
            '<section><p>Synthetic visualization</p></section>', '[]',
            ${referenceJson}, ${diagnosticsJson}, '{}',
            ${input.byteLength}, ${input.state}, ${createdAt}
          )
        `;
      };

      const seedHistory = (input: {
        readonly id: string;
        readonly threadId: string;
        readonly revisionId: string;
        readonly artifactId: string;
        readonly nativeCallKey: string;
        readonly byteLength: number;
      }) => {
        const referenceJson = makeReferenceJson(input.artifactId, input.revisionId);
        return sql`
          INSERT INTO visualization_history (
            id, thread_id, turn_id, message_id, origin_item_id,
            occurred_at, actor_json, reference_json, revision_id,
            native_call_key, byte_length
          ) VALUES (
            ${input.id}, ${input.threadId}, 'turn-1', 'msg-1', ${`origin-${input.id}`},
            ${createdAt}, '{"type":"root"}', ${referenceJson}, ${input.revisionId},
            ${input.nativeCallKey}, ${input.byteLength}
          )
        `;
      };

      // Active capabilities for threads A and B.
      yield* sql`
        INSERT INTO visualization_session_capabilities (
          thread_id, provider_instance_id, session_generation, runtime_generation,
          token_digest, server_name, active
        ) VALUES
          ('thread-a', 'codex_fixture', 'gen-a', 'rt-1', ${"a".repeat(64)}, 'cafe-visualizations-aaaaaaaaaaaaaaaaaaaaaa', 1),
          ('thread-b', 'codex_fixture', 'gen-b', 'rt-1', ${"b".repeat(64)}, 'cafe-visualizations-bbbbbbbbbbbbbbbbbbbbbb', 1)
      `;

      // Thread A: one ready revision without any history/invocation reference yet,
      // plus one claimed ready revision.
      yield* seedArtifact({
        revisionId: "rev-a-unreferenced",
        artifactId: "art-a-unreferenced",
        threadId: "thread-a",
        requestId: "req-a-1",
        byteLength: 6000,
        state: "ready",
      });
      yield* seedArtifact({
        revisionId: "rev-a-claimed",
        artifactId: "art-a-claimed",
        threadId: "thread-a",
        requestId: "req-a-2",
        byteLength: 7000,
        state: "ready",
      });
      yield* seedHistory({
        id: "hist-a-1",
        threadId: "thread-a",
        revisionId: "rev-a-claimed",
        artifactId: "art-a-claimed",
        nativeCallKey: "call-a-1",
        byteLength: 4200,
      });

      // Thread B: one owned ready revision, one pending revision, and one ready
      // revision shared via a forked history reference in thread C.
      yield* seedArtifact({
        revisionId: "rev-b-ready",
        artifactId: "art-b-ready",
        threadId: "thread-b",
        requestId: "req-b-1",
        byteLength: 5000,
        state: "ready",
      });
      yield* seedArtifact({
        revisionId: "rev-b-pending",
        artifactId: "art-b-pending",
        threadId: "thread-b",
        requestId: "req-b-2",
        byteLength: 4500,
        state: "pending",
      });
      yield* seedArtifact({
        revisionId: "rev-b-shared",
        artifactId: "art-b-shared",
        threadId: "thread-b",
        requestId: "req-b-3",
        byteLength: 8000,
        state: "ready",
      });
      yield* seedHistory({
        id: "hist-b-ready",
        threadId: "thread-b",
        revisionId: "rev-b-ready",
        artifactId: "art-b-ready",
        nativeCallKey: "call-b-1",
        byteLength: 4100,
      });
      yield* seedHistory({
        id: "hist-b-shared",
        threadId: "thread-b",
        revisionId: "rev-b-shared",
        artifactId: "art-b-shared",
        nativeCallKey: "call-b-2",
        byteLength: 4300,
      });
      yield* seedHistory({
        id: "hist-c-shared",
        threadId: "thread-c",
        revisionId: "rev-b-shared",
        artifactId: "art-b-shared",
        nativeCallKey: "copy:thread-c:call-b-2",
        byteLength: 4400,
      });
      yield* sql`
        INSERT INTO visualization_invocations (
          invocation_id, proof_digest, thread_id, provider_instance_id,
          session_generation, runtime_generation, server_name, tool_name,
          input_sha256, revision_id, native_call_key, expires_at
        ) VALUES (
          'inv-b-1', ${"c".repeat(64)}, 'thread-b', 'codex_fixture',
          'gen-b', 'rt-1', 'cafe-visualizations-bbbbbbbbbbbbbbbbbbbbbb', 'publish_visualization',
          ${"1".repeat(64)}, 'rev-b-ready', NULL, ${expiresAt}
        )
      `;
      yield* sql`
        INSERT INTO visualization_viewer_tickets (
          ticket_digest, thread_id, revision_id, host_generation, expires_at
        ) VALUES (
          ${"d".repeat(64)}, 'thread-b', 'rev-b-ready', 'host-1', ${expiresAt}
        )
      `;

      // Upgrade from 122 to 123 on the populated database and verify idempotence.
      expect(yield* runMigrations({ toMigrationInclusive: 123 })).toEqual([
        [123, "VisualizationReferenceRetirement"],
      ]);
      expect(yield* runMigrations({ toMigrationInclusive: 123 })).toEqual([]);

      // Hard-deleting B must leave A's ready rows (including unreferenced) and
      // C's shared reference intact while retiring B's unshared owned rows.
      yield* sql`
        INSERT INTO hard_deleted_threads (thread_id, deleted_at)
        VALUES ('thread-b', ${deletedAt})
      `;

      expect(
        yield* sql<{ readonly revisionId: string; readonly state: string }>`
          SELECT revision_id AS "revisionId", state
          FROM visualization_artifacts
          ORDER BY revision_id ASC
        `,
      ).toEqual([
        { revisionId: "rev-a-claimed", state: "ready" },
        { revisionId: "rev-a-unreferenced", state: "ready" },
        { revisionId: "rev-b-pending", state: "retired" },
        { revisionId: "rev-b-ready", state: "retired" },
        { revisionId: "rev-b-shared", state: "ready" },
      ]);

      expect(
        yield* sql<{ readonly threadId: string; readonly active: number }>`
          SELECT thread_id AS "threadId", active
          FROM visualization_session_capabilities
          ORDER BY thread_id ASC
        `,
      ).toEqual([
        { threadId: "thread-a", active: 1 },
        { threadId: "thread-b", active: 0 },
      ]);
      expect(
        yield* sql<{ readonly id: string; readonly threadId: string }>`
          SELECT id, thread_id AS "threadId"
          FROM visualization_history
          ORDER BY id ASC
        `,
      ).toEqual([
        { id: "hist-a-1", threadId: "thread-a" },
        { id: "hist-c-shared", threadId: "thread-c" },
      ]);
      expect(
        yield* sql`SELECT invocation_id FROM visualization_invocations WHERE thread_id = 'thread-b'`,
      ).toEqual([]);
      expect(
        yield* sql`SELECT ticket_digest FROM visualization_viewer_tickets WHERE thread_id = 'thread-b'`,
      ).toEqual([]);

      // Storage and per-thread byte accounting match surviving artifacts + history.
      expect(
        yield* sql<{
          readonly bytes: number;
          readonly artifacts: number;
          readonly history: number;
        }>`SELECT bytes, artifacts, history FROM visualization_storage_quota WHERE singleton = 1`,
      ).toEqual([{ bytes: 39100, artifacts: 5, history: 2 }]);
      expect(
        yield* sql<{ readonly threadId: string; readonly bytes: number }>`
          SELECT thread_id AS "threadId", bytes
          FROM visualization_thread_quota
          ORDER BY thread_id ASC
        `,
      ).toEqual([
        { threadId: "thread-a", bytes: 17200 },
        { threadId: "thread-b", bytes: 17500 },
        { threadId: "thread-c", bytes: 4400 },
      ]);

      // Hard-deleting fork C removes the final reference to rev-b-shared and retires it,
      // while A's unreferenced and claimed revisions still survive.
      yield* sql`
        INSERT INTO hard_deleted_threads (thread_id, deleted_at)
        VALUES ('thread-c', ${deletedAt})
      `;

      expect(
        yield* sql<{ readonly revisionId: string; readonly state: string }>`
          SELECT revision_id AS "revisionId", state
          FROM visualization_artifacts
          ORDER BY revision_id ASC
        `,
      ).toEqual([
        { revisionId: "rev-a-claimed", state: "ready" },
        { revisionId: "rev-a-unreferenced", state: "ready" },
        { revisionId: "rev-b-pending", state: "retired" },
        { revisionId: "rev-b-ready", state: "retired" },
        { revisionId: "rev-b-shared", state: "retired" },
      ]);

      // Deleting retired artifacts reclaims all of B's bytes while preserving A's exact accounting.
      yield* sql`DELETE FROM visualization_artifacts WHERE state = 'retired'`;
      expect(
        yield* sql<{
          readonly bytes: number;
          readonly artifacts: number;
          readonly history: number;
        }>`SELECT bytes, artifacts, history FROM visualization_storage_quota WHERE singleton = 1`,
      ).toEqual([{ bytes: 17200, artifacts: 2, history: 1 }]);
      expect(
        yield* sql<{ readonly threadId: string; readonly bytes: number }>`
          SELECT thread_id AS "threadId", bytes
          FROM visualization_thread_quota
          ORDER BY thread_id ASC
        `,
      ).toEqual([
        { threadId: "thread-a", bytes: 17200 },
        { threadId: "thread-b", bytes: 0 },
        { threadId: "thread-c", bytes: 0 },
      ]);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
