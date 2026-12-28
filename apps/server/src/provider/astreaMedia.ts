import {
  ASTREA_SEND_TURN_MAX_ATTACHMENTS,
  ChatAttachment,
  type ProviderInstanceId,
  type ThreadId,
  type UploadOrPersistedChatAttachment,
} from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { computeAttachmentContentSha256 } from "../attachmentContentCommitment.ts";
import { FILE_ATTACHMENT_PROVISIONAL_TTL_MS } from "../fileAttachmentLifecycle.ts";
import {
  normalizeFileAttachmentMimeType,
  normalizeFileAttachmentName,
} from "../fileAttachmentStore.ts";
import { parseBase64DataUrl } from "../imageMime.ts";
import { AstreaContentError, type AstreaContent } from "./astreaContent.ts";
import {
  isAstreaSelection,
  openAstreaView,
  ownAstreaThread,
  readAstreaOwner,
} from "./astreaPrivacy.ts";

type Sql = SqlClient.SqlClient;
const unavailable = () => new AstreaContentError();
export const ASTREA_FILE_LIMIT = 10 * 1024 * 1024;
const IMAGE_LIMIT = 5 * 1024 * 1024;
const safeImage = /^image\/(?:png|jpeg|jpg|gif|webp|avif)$/u;
export const isAstreaHandle = (id: string) => /^astrea_[a-f0-9-]{36}$/u.test(id);
const attachmentKeys = (id: string) => ["attachment." + id, "bytes." + id] as const;

// Block legacy image/file URLs as soon as a thread is reserved for private
// storage. Files can outlive the migration transaction if cleanup is retried.
// Server-issued legacy IDs are lowercase, even on case-insensitive volumes.
export const privateLegacyAttachment = (sql: Sql, id: string) =>
  sql`
  SELECT 1 FROM attachment_content_commitments c JOIN astrea_content_owners o USING(thread_id)
  WHERE c.attachment_id IN (${id},${id.toLowerCase()})
  UNION ALL SELECT 1 FROM file_attachment_uploads f JOIN astrea_content_owners o USING(thread_id)
  WHERE f.attachment_id IN (${id},${id.toLowerCase()}) LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => true),
  );

const Metadata = Schema.fromJsonString(
  Schema.Struct({
    attachment: ChatAttachment,
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  }),
);

const encodeMetadata = Schema.encodeSync(Metadata);
const decodeMetadata = Schema.decodeUnknownEffect(Metadata);
const decodeAttachment = Schema.decodeUnknownEffect(ChatAttachment);

// Pre-send uploads have no projected thread yet. For all other callers check
// both the immutable ownership record and the current projected provider. This
// also keeps old upload clients from writing a private attachment to disk.
export const astreaAttachmentInstance = (
  sql: Sql,
  threadId: ThreadId,
  requested?: ProviderInstanceId,
) =>
  Effect.gen(function* () {
    const owner = yield* readAstreaOwner(sql, threadId);
    const [projection] = yield* sql<{ instanceId: ProviderInstanceId | null }>`
      SELECT COALESCE(json_extract(model_selection_json,'$.instanceId'), json_extract(model_selection_json,'$.provider')) AS instanceId
      FROM projection_threads WHERE thread_id=${threadId}`.pipe(Effect.mapError(unavailable));
    const projected = projection?.instanceId;
    const selected = owner?.instanceId ?? requested ?? projected;
    if (
      owner ||
      isAstreaSelection(sql, projected ?? undefined) ||
      isAstreaSelection(sql, requested)
    ) {
      if (
        !selected ||
        (requested && requested !== selected) ||
        (projected && projected !== selected)
      )
        return yield* unavailable();
      return selected;
    }
    return undefined;
  });

const handleThread = (sql: Sql, id: string, threadId?: ThreadId) =>
  Effect.gen(function* () {
    if (!isAstreaHandle(id)) return yield* unavailable();
    const [row] = yield* sql<{ threadId: ThreadId }>`
    SELECT thread_id AS threadId FROM astrea_media_handles
    WHERE id=${id} AND state IN ('provisional','retained')`.pipe(Effect.mapError(unavailable));
    if (!row || (threadId && row.threadId !== threadId)) return yield* unavailable();
    return row.threadId;
  });

const contentForThread = (sql: Sql, threadId: ThreadId) =>
  Effect.gen(function* () {
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner) return yield* unavailable();
    return yield* openAstreaView(sql, owner);
  });

// The routing table contains opaque handles only. Names, MIME types, byte
// counts, SHA-256 commitments and the originals are a single native transaction.
export const storeAstreaAttachment = (
  sql: Sql,
  threadId: ThreadId,
  store: AstreaContent,
  input: {
    readonly type: "file" | "image";
    readonly name: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
    readonly provisional: boolean;
    readonly migrationHandle?: string;
  },
) =>
  Effect.gen(function* () {
    const id = input.migrationHandle ?? "astrea_" + crypto.randomUUID();
    if (!isAstreaHandle(id)) return yield* unavailable();
    const sizeBytes = input.bytes.byteLength;
    const mimeType = normalizeFileAttachmentMimeType(input.mimeType);
    if (
      sizeBytes <= 0 ||
      sizeBytes > (input.type === "image" ? IMAGE_LIMIT : ASTREA_FILE_LIMIT) ||
      (input.type === "image" && !safeImage.test(mimeType))
    )
      return yield* unavailable();
    const attachment = yield* decodeAttachment({
      type: input.type,
      id,
      name: normalizeFileAttachmentName(input.name),
      mimeType,
      sizeBytes,
    }).pipe(Effect.mapError(unavailable));
    const [metaId, bytesId] = attachmentKeys(id);
    // Register provisionally first. Interrupted writes and confirmed but
    // unacknowledged uploads are reclaimed by the same bounded cleanup worker.
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO astrea_media_handles (id,thread_id,created_at,state)
      SELECT ${id},${threadId},${now},'provisional' FROM astrea_content_owners
      WHERE thread_id=${threadId} AND account_key=${store.accountKey} AND profile_id=${store.profileId}
      ON CONFLICT(id) DO NOTHING`.pipe(Effect.mapError(unavailable));
    yield* handleThread(sql, id, threadId);
    yield* store.put(threadId, [
      {
        id: metaId,
        expectedRevision: 0,
        value: {
          kind: "json",
          data: encodeMetadata({ attachment, sha256: computeAttachmentContentSha256(input.bytes) }),
        },
      },
      {
        id: bytesId,
        expectedRevision: 0,
        value: { kind: "binary", data: Buffer.from(input.bytes).toString("base64") },
      },
    ]);
    if (input.provisional) yield* handleThread(sql, id, threadId);
    else yield* retainAstreaAttachment(sql, threadId, id);
    return attachment;
  });

export const readAstreaAttachment = (
  sql: Sql,
  id: string,
  expectedThread?: ThreadId,
  expected?: ChatAttachment,
) =>
  Effect.gen(function* () {
    const threadId = yield* handleThread(sql, id, expectedThread);
    const store = yield* contentForThread(sql, threadId);
    const [meta, body] = yield* store.get(threadId, attachmentKeys(id));
    if (
      meta?.value?.kind !== "json" ||
      body?.value?.kind !== "binary" ||
      meta.revision !== 1 ||
      body.revision !== 1
    )
      return yield* unavailable();
    const { attachment, sha256 } = yield* decodeMetadata(meta.value.data).pipe(
      Effect.mapError(unavailable),
    );
    if (
      attachment.id !== id ||
      attachment.sizeBytes <= 0 ||
      attachment.sizeBytes > (attachment.type === "image" ? IMAGE_LIMIT : ASTREA_FILE_LIMIT) ||
      (attachment.type === "image" && !safeImage.test(attachment.mimeType)) ||
      (expected &&
        (expected.id !== id ||
          expected.type !== attachment.type ||
          expected.name !== attachment.name ||
          expected.mimeType !== attachment.mimeType ||
          expected.sizeBytes !== attachment.sizeBytes))
    )
      return yield* unavailable();
    const bytes = Buffer.from(body.value.data, "base64");
    if (
      bytes.length !== attachment.sizeBytes ||
      bytes.toString("base64") !== body.value.data ||
      computeAttachmentContentSha256(bytes) !== sha256
    )
      return yield* unavailable();
    yield* handleThread(sql, id, threadId);
    return { threadId, attachment, bytes };
  });

export const retainAstreaAttachment = (sql: Sql, threadId: ThreadId, id: string) =>
  Effect.gen(function* () {
    yield* handleThread(sql, id, threadId);
    const retained = yield* sql`UPDATE astrea_media_handles SET state='retained'
      WHERE id=${id} AND thread_id=${threadId} AND state IN ('provisional','retained')
      RETURNING id`.pipe(Effect.mapError(unavailable));
    if (!retained.length) return yield* unavailable();
  });

export const discardAstreaAttachment = (sql: Sql, threadId: ThreadId, id: string) =>
  Effect.gen(function* () {
    // Claim before deleting bytes. If the provider is offline, a later sweep
    // retries this tombstone and a concurrent retain cannot resurrect the ID.
    const claimed = yield* sql`UPDATE astrea_media_handles SET state='discarded'
      WHERE id=${id} AND thread_id=${threadId} AND state IN ('provisional','discarded')
      RETURNING id`.pipe(Effect.mapError(unavailable));
    if (!claimed.length) return;
    const store = yield* contentForThread(sql, threadId);
    // Both immutable rows are born in the same native transaction. Observe
    // only the small metadata row, then delete both using the same revision
    // fence. An expired upload never needs to pull its entire body into Cafe.
    const keys = attachmentKeys(id);
    const [metadata] = yield* store.get(threadId, [keys[0]]);
    if (!metadata || (metadata.value && metadata.revision !== 1)) return yield* unavailable();
    if (metadata.value)
      yield* store.remove(
        threadId,
        keys.map((id) => ({ id, expectedRevision: 1 })),
      );
    yield* sql`DELETE FROM astrea_media_handles WHERE id=${id} AND thread_id=${threadId}
      AND state='discarded'`.pipe(Effect.mapError(unavailable));
  });

export const cleanupAstreaAttachments = (sql: Sql, now: number) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ id: string; threadId: ThreadId }>`
      SELECT id,thread_id AS threadId FROM astrea_media_handles
      WHERE state='discarded' OR (state='provisional' AND created_at<${now - FILE_ATTACHMENT_PROVISIONAL_TTL_MS})
      ORDER BY created_at LIMIT 16`;
    for (const row of rows)
      yield* discardAstreaAttachment(sql, row.threadId, row.id).pipe(Effect.ignore);
  });

export const normalizeAstreaAttachments = (
  sql: Sql,
  threadId: ThreadId,
  instanceId: ProviderInstanceId,
  attachments: readonly UploadOrPersistedChatAttachment[],
  allowExistingImages: boolean,
) =>
  Effect.gen(function* () {
    if (
      attachments.length > ASTREA_SEND_TURN_MAX_ATTACHMENTS ||
      attachments.reduce((n, a) => n + a.sizeBytes, 0) > 16 * 1024 * 1024
    )
      return yield* unavailable();
    const store = yield* ownAstreaThread(sql, threadId, instanceId);
    return yield* Effect.forEach(attachments, (attachment) =>
      Effect.gen(function* () {
        if ("dataUrl" in attachment) {
          const parsed = parseBase64DataUrl(attachment.dataUrl);
          if (
            !parsed ||
            parsed.mimeType !== attachment.mimeType.toLowerCase() ||
            attachment.sizeBytes > IMAGE_LIMIT
          )
            return yield* unavailable();
          const bytes = Buffer.from(parsed.base64, "base64");
          if (bytes.length !== attachment.sizeBytes || bytes.toString("base64") !== parsed.base64)
            return yield* unavailable();
          return yield* storeAstreaAttachment(sql, threadId, store, {
            type: "image",
            name: attachment.name,
            mimeType: parsed.mimeType,
            bytes,
            provisional: false,
          });
        }
        // An ordinary provisional file can never stand in for encrypted media.
        if (
          attachment.type === "image-upload" ||
          (attachment.type === "image" && !allowExistingImages)
        )
          return yield* unavailable();
        const stored = yield* readAstreaAttachment(sql, attachment.id, threadId, attachment);
        yield* retainAstreaAttachment(sql, threadId, attachment.id);
        return stored.attachment;
      }),
    );
  });
