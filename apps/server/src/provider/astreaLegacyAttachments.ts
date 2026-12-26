// @effect-diagnostics nodeBuiltinImport:off
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ChatAttachment, type ThreadId } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { computeAttachmentContentSha256 } from "../attachmentContentCommitment.ts";
import {
  attachmentRelativePath,
  parseAttachmentIdFromRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { readStoredFileAttachment } from "../fileAttachmentStore.ts";
import { collectAttachmentReferences } from "../persistence/attachmentReferences.ts";
import { type AstreaContent, AstreaContentError } from "./astreaContent.ts";
import {
  ASTREA_FILE_LIMIT,
  isAstreaHandle,
  readAstreaAttachment,
  storeAstreaAttachment,
} from "./astreaMedia.ts";
import { readAstreaOwner } from "./astreaPrivacy.ts";
import { historyDigest } from "./nativeHistory.ts";

const unavailable = () => new AstreaContentError();
type Sql = SqlClient.SqlClient;
type Result<T> = Effect.Effect<T, AstreaContentError>;

// Keep filesystem identities lossless, including 64-bit APFS inode numbers.
// The encrypted recovery record contains no path. Reconstruct paths only from
// validated, thread-owned handles and Cafe's configured attachment directory.
const Root = Schema.Struct({ dev: Schema.String, ino: Schema.String });
const Identity = Schema.Struct({ ...Root.fields, size: Schema.String, ctimeNs: Schema.String });
type Identity = typeof Identity.Type;
const Original = Schema.Struct({
  attachment: ChatAttachment,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  body: Identity,
  metadata: Schema.optional(Identity),
});
type Original = typeof Original.Type;
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    root: Root,
    originals: Schema.Array(Original).check(Schema.isMinLength(1)),
  }),
);
const encodeManifest = Schema.encodeEffect(Manifest);
const decodeManifest = Schema.decodeUnknownEffect(Manifest);
const rootIdentity = (stat: BigIntStats) => ({ dev: String(stat.dev), ino: String(stat.ino) });
const identity = (stat: BigIntStats) => ({
  ...rootIdentity(stat),
  size: String(stat.size),
  ctimeNs: String(stat.ctimeNs),
});
const sameIdentity = (a: Identity, b: Identity) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs;
const inspect = async (path: string) => {
  const stat = await lstat(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1n ||
    (process.platform !== "win32" && (stat.mode & 0o077n) !== 0n)
  )
    throw unavailable();
  return identity(stat);
};
const readImage = async (path: string, expected: Identity, expectedSize: number) => {
  if (expected.size !== String(expectedSize) || expectedSize <= 0 || expectedSize > 5 * 1024 * 1024)
    throw unavailable();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !sameIdentity(expected, identity(stat))) throw unavailable();
    const bytes = Buffer.alloc(expectedSize + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (
      offset !== expectedSize ||
      !sameIdentity(expected, identity(await handle.stat({ bigint: true })))
    )
      throw unavailable();
    return bytes.subarray(0, expectedSize);
  } finally {
    await handle.close();
  }
};

const commitment = (sql: Sql, threadId: ThreadId, attachment: ChatAttachment) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{ digest: string }>`SELECT content_sha256 AS digest
    FROM attachment_content_commitments WHERE thread_id=${threadId}
    AND attachment_id=${attachment.id} AND size_bytes=${attachment.sizeBytes}
    AND NOT EXISTS(SELECT 1 FROM file_attachment_uploads WHERE attachment_id=${attachment.id}
      AND (thread_id<>${threadId} OR state='deleting'))`.pipe(Effect.mapError(unavailable));
    if (!row) return yield* unavailable();
    return row.digest;
  });

const checkReferences = (
  sql: Sql,
  threadId: ThreadId,
  content: AstreaContent,
  attachmentsDir: string,
  expectedRoot: typeof Root.Type,
  sources: readonly ChatAttachment[],
  includeSelf: boolean,
) =>
  Effect.gen(function* () {
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner || owner.accountKey !== content.accountKey || owner.profileId !== content.profileId)
      return yield* unavailable();
    const ids = new Set<string>();
    const expectedPaths = new Set<string>();
    const segment = toSafeThreadAttachmentSegment(threadId);
    for (const attachment of sources) {
      const { id } = attachment;
      if (
        ids.has(id) ||
        !segment ||
        parseThreadSegmentFromAttachmentId(id) !== segment ||
        attachment.sizeBytes <= 0 ||
        attachment.sizeBytes > ASTREA_FILE_LIMIT
      )
        return yield* unavailable();
      ids.add(id);
      expectedPaths.add(attachmentRelativePath(attachment));
      if (attachment.type === "file") expectedPaths.add(id + ".metadata.json");
    }
    const references = yield* collectAttachmentReferences(
      sql,
      expectedPaths,
      includeSelf ? undefined : { exclude: threadId },
    ).pipe(Effect.mapError(unavailable));
    if (references.unreadable || references.attachmentIds.size) return yield* unavailable();
    yield* Effect.tryPromise({
      try: async () => {
        const root = await lstat(attachmentsDir, { bigint: true });
        if (
          !root.isDirectory() ||
          String(root.dev) !== expectedRoot.dev ||
          String(root.ino) !== expectedRoot.ino
        )
          throw unavailable();
        // Refuse ambiguous derivatives and duplicate extensions. A matching
        // filename prefix alone never authorizes deletion of a second copy.
        for (const name of await readdir(attachmentsDir)) {
          const id = parseAttachmentIdFromRelativePath(name);
          if (id && ids.has(id) && !expectedPaths.has(name)) throw unavailable();
        }
      },
      catch: unavailable,
    });
  });

const migratedId = (content: AstreaContent, threadId: ThreadId, id: string) =>
  "astrea_" + historyDigest(["astrea-migrate-v1", content.profileId, threadId, id]).slice(0, 36);
const manifestId = (content: AstreaContent, threadId: ThreadId, data: string) =>
  "legacy-cleanup." +
  historyDigest(["astrea-cleanup-v1", content.accountKey, content.profileId, threadId, data]);

const alreadyRemoved = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
const unchanged = async (path: string, expected: Identity) => {
  let current;
  try {
    current = await inspect(path);
  } catch (error) {
    if (alreadyRemoved(error)) return false;
    throw error;
  }
  if (!sameIdentity(expected, current)) throw unavailable();
  return true;
};

export const readPendingCleanup = (sql: Sql, threadId: ThreadId) =>
  sql<{
    recordId: string;
    attachmentCount: number;
  }>`SELECT record_id AS recordId, attachment_count AS attachmentCount
     FROM astrea_migration_cleanup WHERE thread_id=${threadId}`.pipe(
    Effect.map((rows) => rows.at(0)),
    Effect.mapError(unavailable),
  );

export const cleanupLegacyAttachments = (
  sql: Sql,
  threadId: ThreadId,
  content: AstreaContent,
  attachmentsDir: string,
  recordId: string,
  authorize: Result<void>,
): Result<void> =>
  Effect.gen(function* () {
    const pending = yield* readPendingCleanup(sql, threadId);
    if (!pending || pending.recordId !== recordId) return yield* unavailable();
    const [record] = yield* content.get(threadId, [recordId]);
    if (
      record?.revision !== 1 ||
      record.value?.kind !== "json" ||
      manifestId(content, threadId, record.value.data) !== recordId
    )
      return yield* unavailable();
    const { root, originals } = yield* decodeManifest(record.value.data).pipe(
      Effect.mapError(unavailable),
    );
    if (originals.length !== pending.attachmentCount) return yield* unavailable();
    const sources = originals.map((o) => o.attachment);
    yield* checkReferences(sql, threadId, content, attachmentsDir, root, sources, true);
    const files = new Map<string, Identity>();
    for (const { attachment, body, metadata, sha256 } of originals) {
      if ((attachment.type === "file") !== !!metadata) return yield* unavailable();
      const native = yield* readAstreaAttachment(
        sql,
        migratedId(content, threadId, attachment.id),
        threadId,
      );
      if (
        computeAttachmentContentSha256(native.bytes) !== sha256 ||
        native.attachment.type !== attachment.type
      )
        return yield* unavailable();
      files.set(join(attachmentsDir, attachmentRelativePath(attachment)), body);
      if (metadata) files.set(join(attachmentsDir, attachment.id + ".metadata.json"), metadata);
    }
    // Never hold SQLite across a potentially slow native read. Claim the exact
    // committed marker under the writer lock before unlinking. An interruption
    // rolls that claim back, and missing originals can be skipped on retry.
    yield* authorize;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const claim = yield* sql`DELETE FROM astrea_migration_cleanup
      WHERE thread_id=${threadId} AND record_id=${recordId} RETURNING thread_id`;
          if (!claim.length) return yield* unavailable();
          yield* checkReferences(sql, threadId, content, attachmentsDir, root, sources, true);
          for (const { attachment, sha256 } of originals) {
            if ((yield* commitment(sql, threadId, attachment)) !== sha256)
              return yield* unavailable();
          }
          yield* Effect.tryPromise({
            try: async () => {
              for (const [path, expected] of files) await unchanged(path, expected);
            },
            catch: unavailable,
          });
          // A Node unlink cannot be cancelled. Keep the writer lock until
          // each issued unlink settles, then permit interruption before the
          // next file. The pending marker rolls back on interruption.
          for (const [path, expected] of files)
            yield* Effect.tryPromise({
              try: async () => {
                if (await unchanged(path, expected)) await unlink(path);
              },
              catch: unavailable,
            }).pipe(Effect.uninterruptible);
          for (const { id } of sources) {
            yield* sql`DELETE FROM attachment_content_commitments WHERE thread_id=${threadId} AND attachment_id=${id}`;
            yield* sql`DELETE FROM file_attachment_uploads WHERE thread_id=${threadId} AND attachment_id=${id}`;
          }
        }),
      )
      .pipe(Effect.mapError(unavailable));
    // At this point cleanup is durable. A lone encrypted manifest is harmless
    // if its acknowledgement is lost; normal namespace retirement releases it.
    yield* content.remove(threadId, [{ id: recordId, expectedRevision: 1 }]).pipe(Effect.ignore);
  });

type Staged = {
  readonly mapped: ReadonlyMap<string, ChatAttachment>;
  readonly checkpoint: Result<void>;
  readonly cleanup: Result<void>;
};
export const stageLegacyAttachments = (
  sql: Sql,
  threadId: ThreadId,
  content: AstreaContent,
  attachmentsDir: string,
  attachments: readonly ChatAttachment[],
  authorize: Result<void> = Effect.void,
): Result<Staged> =>
  Effect.gen(function* () {
    const mapped = new Map<string, ChatAttachment>();
    const sources = new Map<string, ChatAttachment>();
    for (const attachment of attachments) {
      const { id } = attachment;
      const prior = sources.get(id);
      if (
        prior &&
        (prior.name !== attachment.name ||
          prior.sizeBytes !== attachment.sizeBytes ||
          prior.mimeType !== attachment.mimeType ||
          prior.type !== attachment.type)
      )
        return yield* unavailable();
      if (isAstreaHandle(id)) {
        yield* readAstreaAttachment(sql, id, threadId, attachment);
        mapped.set(id, attachment);
      } else sources.set(id, attachment);
    }
    if (!sources.size) return { mapped, checkpoint: Effect.void, cleanup: Effect.void };
    const root = yield* Effect.tryPromise({
      try: async () => rootIdentity(await lstat(attachmentsDir, { bigint: true })),
      catch: unavailable,
    });
    yield* checkReferences(
      sql,
      threadId,
      content,
      attachmentsDir,
      root,
      [...sources.values()],
      false,
    );
    const originals: Original[] = [];
    for (const [id, attachment] of sources) {
      const sha256 = yield* commitment(sql, threadId, attachment);
      const { bytes, body, metadata } = yield* Effect.tryPromise({
        try: async () => {
          const path = join(attachmentsDir, attachmentRelativePath(attachment));
          const body = await inspect(path);
          if (attachment.type === "image")
            return {
              bytes: await readImage(path, body, attachment.sizeBytes),
              body,
              metadata: undefined,
            };
          const metadata = await inspect(join(attachmentsDir, id + ".metadata.json"));
          const { bytes } = await readStoredFileAttachment({
            attachmentsDir,
            threadId,
            attachment,
          });
          return { bytes, body, metadata };
        },
        catch: unavailable,
      });
      if (computeAttachmentContentSha256(bytes) !== sha256) return yield* unavailable();
      originals.push({ attachment, sha256, body, ...(metadata ? { metadata } : {}) });
      // Stable across interruption before the event rewrite. Native CAS accepts
      // the identical original a second time but refuses replacement bytes.
      const migrationHandle = migratedId(content, threadId, id);
      const migrated = yield* storeAstreaAttachment(sql, threadId, content, {
        ...attachment,
        bytes,
        provisional: false,
        migrationHandle,
      });
      const copy = yield* readAstreaAttachment(sql, migrationHandle, threadId, migrated);
      if (!copy.bytes.equals(bytes)) return yield* unavailable();
      mapped.set(id, migrated);
    }
    const data = yield* encodeManifest({ version: 1, root, originals }).pipe(
      Effect.mapError(unavailable),
    );
    const recordId = manifestId(content, threadId, data);
    yield* content.put(threadId, [
      { id: recordId, expectedRevision: 0, value: { kind: "json", data } },
    ]);
    const [copy] = yield* content.get(threadId, [recordId]);
    if (copy?.revision !== 1 || copy.value?.kind !== "json" || copy.value.data !== data)
      return yield* unavailable();
    return {
      mapped,
      checkpoint: sql`INSERT INTO astrea_migration_cleanup (thread_id,record_id,attachment_count)
      VALUES(${threadId},${recordId},${originals.length})`.pipe(
        Effect.asVoid,
        Effect.mapError(unavailable),
      ),
      cleanup: cleanupLegacyAttachments(
        sql,
        threadId,
        content,
        attachmentsDir,
        recordId,
        authorize,
      ),
    };
  });
