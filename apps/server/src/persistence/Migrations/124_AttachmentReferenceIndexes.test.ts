import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as Statement from "effect/unstable/sql/Statement";

import { collectAttachmentReferences } from "../attachmentReferences.ts";
import { runMigrations } from "../Migrations.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const image = (id: string) =>
  encodeJson([{ id, type: "image", name: "photo.png", mimeType: "image/png", sizeBytes: 1 }]);

it.effect(
  "protects later-page references and unreadable rows without walking text-only history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 123 });
      const now = "2026-12-14T00:00:00.000Z";
      const kept = "source-00000000-0000-4000-8000-000000000001";
      const queued = "source-00000000-0000-4000-8000-000000000002";
      const unrelated = image("elsewhere-00000000-0000-4000-8000-000000000003");
      yield* sql`INSERT INTO projection_threads (thread_id,project_id,title,created_at,updated_at)
      VALUES ('copy',NULL,'Copy',${now},${now})`;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<600)
      INSERT INTO projection_thread_messages
        (thread_id,message_id,role,text,attachments_json,is_streaming,created_at,updated_at)
      SELECT 'copy',printf('msg-%03d',i),'user','text',
        CASE WHEN i=600 THEN ${image(kept)} WHEN i%2=0 THEN '[]' ELSE ${unrelated} END,0,${now},${now} FROM n`;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<260)
      INSERT INTO projection_thread_follow_ups
        (thread_id,item_id,sort_order,revision,prompt_text,attachments_json,model_selection_json,runtime_mode,interaction_mode,queued_at,updated_at)
      SELECT 'copy',printf('q-%03d',i),i,1,'queued',
        CASE WHEN i=260 THEN ${image(queued)} ELSE ${unrelated} END,'{}','full-access','default',${now},${now} FROM n`;
      yield* runMigrations({ toMigrationInclusive: 124 });
      const reads: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const observed = new Proxy(sql, {
        apply(target, self, args) {
          if (typeof args[0] === "string") return Reflect.apply(target, self, args);
          const statement = Reflect.apply(target, self, args) as Statement.Statement<unknown>;
          const compiled = statement.compile();
          if (/SELECT a.thread_id AS owner/.test(compiled[0])) reads.push(compiled);
          return statement;
        },
      });
      const candidates = [kept + ".png", queued + ".png"];
      const refs = yield* collectAttachmentReferences(observed, candidates, { exclude: "source" });
      assert.isFalse(refs.unreadable);
      assert.deepEqual([...refs.attachmentIds.keys()].toSorted(), [kept, queued]);
      const plans = new Set<string>();
      for (const [query, params] of reads) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          "EXPLAIN QUERY PLAN " + query,
          params,
        );
        for (const row of plan) plans.add(row.detail);
      }
      const details = [...plans].join("\n");
      assert.match(details, /SEARCH a USING (?:COVERING )?INDEX idx_message_attachment_rows/);
      assert.match(details, /SEARCH a USING (?:COVERING )?INDEX idx_follow_up_attachment_rows/);
      assert.notMatch(details, /SCAN a(?:$|\n)|USE TEMP B-TREE/);
      const excluded = yield* collectAttachmentReferences(sql, candidates, { exclude: "copy" });
      assert.equal(excluded.attachmentIds.size, 0);
      yield* sql`UPDATE projection_thread_messages SET attachments_json='[' WHERE message_id='msg-599'`;
      assert.isTrue((yield* collectAttachmentReferences(sql, candidates)).unreadable);
    }).pipe(Effect.provide(TestSqliteClient.layerMemory())),
);
