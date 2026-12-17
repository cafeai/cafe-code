import {
  ChatAttachment,
  type ChatFileAttachment,
  type ChatImageAttachment,
  ThreadId,
} from "@cafecode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceTest } from "./Sqlite.test.fixture.ts";
import { pruneUnreferencedFollowUpAttachments } from "./threadFollowUpQueue.ts";

const encodeAttachmentsJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(ChatAttachment)),
);

const NOW = "2026-12-14T00:00:00.000Z";
const DEFAULT_MODEL_SELECTION_JSON = '{"instanceId":"codex","model":"gpt-5.4"}';

const makeImageAttachment = (id: string, name = "shot.png"): ChatImageAttachment => ({
  type: "image",
  id,
  name,
  mimeType: "image/png",
  sizeBytes: 128,
});

const makeFileAttachment = (id: string, name = "notes.txt"): ChatFileAttachment => ({
  type: "file",
  id,
  name,
  mimeType: "text/plain",
  sizeBytes: 256,
});

const withSqlite = <A, E, R>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* body(sql);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceTest));

const insertThread = (sql: SqlClient.SqlClient, threadId: ThreadId) => sql`
  INSERT INTO projection_threads (
    thread_id, project_id, title, model_selection_json,
    runtime_mode, interaction_mode, branch, worktree_path,
    latest_turn_id, created_at, updated_at, archived_at, deleted_at
  ) VALUES (
    ${threadId}, NULL, 'Follow-up attachment test', ${DEFAULT_MODEL_SELECTION_JSON},
    'full-access', 'default', NULL, NULL,
    NULL, ${NOW}, ${NOW}, NULL, NULL
  )
`;

const insertCommitment = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  attachment: ChatAttachment,
  digestChar: string,
) => sql`
  INSERT INTO attachment_content_commitments (
    attachment_id, thread_id, content_sha256, size_bytes
  ) VALUES (
    ${attachment.id}, ${threadId}, ${digestChar.repeat(64)}, ${attachment.sizeBytes}
  )
`;

const insertMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly messageId: string;
    readonly attachmentsJson: string | null;
  },
) => sql`
  INSERT INTO projection_thread_messages (
    message_id, thread_id, turn_id, role, text,
    attachments_json, is_streaming, created_at, updated_at
  ) VALUES (
    ${input.messageId}, ${input.threadId}, NULL, 'user', 'Message',
    ${input.attachmentsJson}, 0, ${NOW}, ${NOW}
  )
`;

const insertFollowUp = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly itemId: string;
    readonly sortOrder: number;
    readonly attachmentsJson: string;
  },
) => sql`
  INSERT INTO projection_thread_follow_ups (
    thread_id, item_id, sort_order, revision, prompt_text,
    attachments_json, model_selection_json, delivery_priority,
    axiom_web_enabled, axiom_command_json, axiom_mcp_revision,
    runtime_mode, interaction_mode, queued_at, updated_at,
    blocked_code, blocked_reason
  ) VALUES (
    ${input.threadId}, ${input.itemId}, ${input.sortOrder}, 1, 'Queued prompt',
    ${input.attachmentsJson}, ${DEFAULT_MODEL_SELECTION_JSON}, NULL,
    NULL, NULL, NULL,
    'full-access', 'default', ${NOW}, ${NOW},
    NULL, NULL
  )
`;

const listCommittedAttachmentIds = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly attachmentId: string }>`
    SELECT attachment_id AS "attachmentId"
    FROM attachment_content_commitments
    WHERE thread_id = ${threadId}
    ORDER BY attachment_id ASC
  `.pipe(Effect.map((rows) => rows.map((row) => row.attachmentId)));

describe("pruneUnreferencedFollowUpAttachments", () => {
  it.effect(
    "prunes only unreferenced image and file candidates while retaining referenced and non-candidate commitments",
    () =>
      withSqlite((sql) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-prune-valid");
          const otherThreadId = ThreadId.make("thread-prune-other");
          yield* insertThread(sql, threadId);
          yield* insertThread(sql, otherThreadId);

          const referencedByMessage = makeImageAttachment("att-1-msg-ref", "kept-msg.png");
          const referencedByQueue = makeImageAttachment("att-2-queue-ref", "kept-queue.png");
          const unreferencedImage = makeImageAttachment("att-3-unreferenced-img", "drop.png");
          const unreferencedFile = makeFileAttachment("att-4-unreferenced-file", "drop.txt");
          const nonCandidate = makeImageAttachment("att-5-non-candidate", "other.png");
          const otherThreadAttachment = makeImageAttachment("att-6-other-thread", "foreign.png");

          yield* insertCommitment(sql, threadId, referencedByMessage, "1");
          yield* insertCommitment(sql, threadId, referencedByQueue, "2");
          yield* insertCommitment(sql, threadId, unreferencedImage, "3");
          yield* insertCommitment(sql, threadId, unreferencedFile, "4");
          yield* insertCommitment(sql, threadId, nonCandidate, "5");
          yield* insertCommitment(sql, otherThreadId, otherThreadAttachment, "6");

          yield* insertMessage(sql, {
            threadId,
            messageId: "msg-null-attachments",
            attachmentsJson: null,
          });
          yield* insertMessage(sql, {
            threadId,
            messageId: "msg-empty-attachments",
            attachmentsJson: "[]",
          });
          yield* insertMessage(sql, {
            threadId,
            messageId: "msg-valid-ref",
            attachmentsJson: encodeAttachmentsJson([referencedByMessage]),
          });
          yield* insertFollowUp(sql, {
            threadId,
            itemId: "item-empty",
            sortOrder: 0,
            attachmentsJson: "[]",
          });
          yield* insertFollowUp(sql, {
            threadId,
            itemId: "item-valid-ref",
            sortOrder: 1,
            attachmentsJson: encodeAttachmentsJson([referencedByQueue]),
          });

          const pruned = yield* pruneUnreferencedFollowUpAttachments(sql, threadId, [
            referencedByMessage,
            referencedByQueue,
            unreferencedImage,
            unreferencedFile,
          ]);

          assert.deepEqual(pruned, [
            "att-3-unreferenced-img.png",
            "att-4-unreferenced-file.bin",
            "att-4-unreferenced-file.metadata.json",
          ]);
          assert.deepEqual(yield* listCommittedAttachmentIds(sql, threadId), [
            referencedByMessage.id,
            referencedByQueue.id,
            nonCandidate.id,
          ]);
          assert.deepEqual(yield* listCommittedAttachmentIds(sql, otherThreadId), [
            otherThreadAttachment.id,
          ]);
        }),
      ),
  );

  for (const source of ["message", "follow-up"]) {
    it.effect(
      `keeps files and commitments until unreadable ${source} attachments can be verified`,
      () =>
        withSqlite((sql) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make("thread-uncertain");
            const healthy = ThreadId.make("thread-independent");
            const image = makeImageAttachment("att-1-image");
            const file = makeFileAttachment("att-2-file");
            const other = makeImageAttachment("att-other");
            yield* insertThread(sql, threadId);
            yield* insertThread(sql, healthy);
            yield* insertCommitment(sql, threadId, image, "a");
            yield* insertCommitment(sql, threadId, file, "b");
            yield* insertCommitment(sql, healthy, other, "c");

            const initial = encodeAttachmentsJson([image]);
            const messageId = "message";
            const itemId = "queued";
            yield* insertMessage(sql, {
              threadId,
              messageId,
              attachmentsJson: source === "message" ? initial : "[]",
            });
            yield* insertFollowUp(sql, {
              threadId,
              itemId,
              sortOrder: 0,
              attachmentsJson: source === "follow-up" ? initial : "[]",
            });
            const setAttachments = (json: string) =>
              source === "message"
                ? sql`UPDATE projection_thread_messages SET attachments_json = ${json} WHERE thread_id = ${threadId} AND message_id = ${messageId}`
                : sql`UPDATE projection_thread_follow_ups SET attachments_json = ${json} WHERE thread_id = ${threadId} AND item_id = ${itemId}`;

            const prune = (candidates: readonly ChatAttachment[]) =>
              pruneUnreferencedFollowUpAttachments(sql, threadId, candidates);
            assert.deepEqual(yield* prune([image]), []);

            // Queue rows have a json_valid constraint. Valid JSON can still fail schema decoding.
            const malformed = ["{}", "null", '[{"type":"image","id":"missing-fields"}]'];
            if (source === "message") malformed.push("[", "");
            for (const json of malformed) {
              yield* setAttachments(json);
              assert.deepEqual(yield* prune([image, file]), []);
              assert.deepEqual(yield* listCommittedAttachmentIds(sql, threadId), [
                image.id,
                file.id,
              ]);
            }

            assert.deepEqual(yield* pruneUnreferencedFollowUpAttachments(sql, healthy, [other]), [
              "att-other.png",
            ]);
            assert.deepEqual(yield* listCommittedAttachmentIds(sql, healthy), []);
            yield* setAttachments(initial);
            assert.deepEqual(yield* prune([image, file]), [
              "att-2-file.bin",
              "att-2-file.metadata.json",
            ]);
            assert.deepEqual(yield* listCommittedAttachmentIds(sql, threadId), [image.id]);
          }),
        ),
    );
  }
});
