import { ChatAttachment } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  parseAttachmentIdFromRelativePath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";

const decodeStoredAttachments = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ChatAttachment)),
);

const referencePageSize = 128;
interface ReferenceRow {
  readonly owner: string;
  readonly entry: string;
  readonly attachments: string;
}

/** Copies can still point at the original image. Walk the two sparse indexes
 * in primary-key order and retain only references to the cleanup candidates.
 * The SQLite adapters materialize a result before yielding its first row. */
export const collectAttachmentReferences = Effect.fn("collectAttachmentReferences")(function* (
  sql: SqlClient.SqlClient,
  paths: Iterable<string>,
  scope?: { readonly only: string } | { readonly exclude: string },
) {
  const candidates = new Set<string>();
  for (const path of paths) {
    const id = parseAttachmentIdFromRelativePath(path);
    if (id) candidates.add(id);
  }
  const attachmentIds = new Map<string, ChatAttachment["type"]>();
  let unreadable = false;
  if (candidates.size === 0) return { attachmentIds, unreadable: false };

  for (const [tableName, keyName] of [
    ["projection_thread_messages", "message_id"],
    ["projection_thread_follow_ups", "item_id"],
  ] as const) {
    const key = sql(keyName);
    const owners =
      scope && "only" in scope
        ? sql`AND a.thread_id = ${scope.only}`
        : sql`${scope ? sql`AND a.thread_id <> ${scope.exclude}` : sql``}
            AND NOT EXISTS (SELECT 1 FROM hard_deleted_threads t WHERE t.thread_id = a.thread_id)`;
    let last: ReferenceRow | undefined;
    while (true) {
      const after = last
        ? sql`AND (a.thread_id, a.${key}) > (${last.owner}, ${last.entry})`
        : sql``;
      const page: ReadonlyArray<ReferenceRow> = yield* sql<ReferenceRow>`
          SELECT a.thread_id AS owner, a.${key} AS entry, a.attachments_json AS attachments
          FROM ${sql(tableName)} a
          WHERE a.attachments_json IS NOT NULL AND a.attachments_json <> '[]'
            ${after}
            ${owners}
          ORDER BY a.thread_id, a.${key}
          LIMIT ${referencePageSize}
        `;
      for (const row of page) {
        const decoded = yield* Effect.result(decodeStoredAttachments(row.attachments));
        if (decoded._tag === "Failure") {
          unreadable = true;
          continue;
        }
        for (const attachment of decoded.success) {
          if (candidates.has(attachment.id)) attachmentIds.set(attachment.id, attachment.type);
        }
      }
      if (page.length < referencePageSize) break;
      last = page.at(-1);
    }
  }
  return { attachmentIds, unreadable };
});

/** A file-name prefix can represent more than one thread. Check exact
 * ledger ownership first and preserve ambiguous, uncommitted images. */
export const collectAttachmentProtection = Effect.fn("collectAttachmentProtection")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  threadSegment: string,
  entries: readonly string[],
  mode: "hard-delete" | "revert",
) {
  const references = yield* collectAttachmentReferences(
    sql,
    entries,
    mode === "hard-delete" ? { exclude: threadId } : undefined,
  );
  const otherOwnedAttachmentIds = new Set<string>();
  const inventory = new Set(entries.map(parseAttachmentIdFromRelativePath));
  let hasCollidingSegmentThread = false;
  for (const name of [
    "attachment_content_commitments",
    "file_attachment_uploads",
    "projection_threads",
  ] as const) {
    const checkingThreads = name === "projection_threads";
    if (checkingThreads && hasCollidingSegmentThread) break;
    const key = sql(checkingThreads ? "thread_id" : "attachment_id");
    let last: string | undefined;
    while (true) {
      const rows: ReadonlyArray<{ owner: string; id: string }> = yield* sql<{
        owner: string;
        id: string;
      }>`
        SELECT a.thread_id AS owner, a.${key} AS id FROM ${sql(name)} a
        WHERE a.thread_id <> ${threadId}
          ${last !== undefined ? sql`AND a.${key} > ${last}` : sql``}
          AND NOT EXISTS (SELECT 1 FROM hard_deleted_threads t WHERE t.thread_id = a.thread_id)
        ORDER BY a.${key}
        LIMIT ${referencePageSize}
      `;
      for (const row of rows) {
        if (!checkingThreads && inventory.has(row.id)) otherOwnedAttachmentIds.add(row.id);
        if (toSafeThreadAttachmentSegment(row.owner) === threadSegment)
          hasCollidingSegmentThread = true;
      }
      if (rows.length < referencePageSize || (checkingThreads && hasCollidingSegmentThread)) break;
      last = rows.at(-1)?.id;
    }
  }
  return {
    otherOwnedAttachmentIds,
    referencedAttachmentIds: references.attachmentIds,
    hasCollidingSegmentThread,
    unreadableReferences: references.unreadable,
  };
});
