// @effect-diagnostics nodeBuiltinImport:off
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, unlink } from "node:fs/promises";
import { createHash, timingSafeEqual } from "node:crypto";
import NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChatFileAttachment, PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@cafecode/contracts";
import { createAttachmentId, parseThreadSegmentFromAttachmentId } from "./attachmentStore.ts";

const MAX_METADATA_BYTES = 8 * 1024;
const MAX_PREVIEW_BYTES = 64 * 1024;
const decodeAttachment = Schema.decodeUnknownSync(ChatFileAttachment);
const decodeMetadata = Schema.decodeUnknownSync(
  Schema.Struct({
    attachment: ChatFileAttachment,
    threadId: Schema.String,
    sha256: Schema.String,
  }),
);

/** Deliberately fixed errors: filenames, paths and parser exceptions never enter diagnostics. */
export class FileAttachmentError extends Error {
  readonly _tag = "FileAttachmentError";
  readonly code: "invalid" | "too-large" | "unavailable" | "busy";
  constructor(code: "invalid" | "too-large" | "unavailable" | "busy") {
    super(
      code === "too-large"
        ? "Files must be 100 MiB or smaller."
        : code === "busy"
          ? "Several files are being processed. Please try again shortly."
          : code === "unavailable"
            ? "This attachment is unavailable. Remove it and attach the file again."
            : "The attachment could not be validated. Please attach it again.",
    );
    this.code = code;
  }
}

export function normalizeFileAttachmentName(name: string): string {
  // Treat both platforms' path separators as separators, irrespective of the
  // host OS. Bidi/control characters must not disguise a file's visible suffix.
  const leaf = name.split(/[/\\]/u).at(-1) ?? "";
  const safe = leaf
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
    .slice(0, 255)
    // A UTF-16 limit can bisect an emoji. Keep stored names URI-encodable for
    // Content-Disposition without allowing a valid upload to break downloads.
    .toWellFormed();
  return safe && safe !== "." && safe !== ".." ? safe : "attachment";
}

export function normalizeFileAttachmentMimeType(mime: string): string {
  const type = mime.trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(type) && type.length <= 100
    ? type
    : "application/octet-stream";
}

export function fileAttachmentStoragePaths(attachmentsDir: string, id: string) {
  if (!parseThreadSegmentFromAttachmentId(id) || id.length > 128) {
    throw new FileAttachmentError("invalid");
  }
  return {
    data: NodePath.join(attachmentsDir, `${id}.bin`),
    metadata: NodePath.join(attachmentsDir, `${id}.metadata.json`),
  };
}

async function verifyRoot(attachmentsDir: string) {
  const info = await lstat(attachmentsDir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new FileAttachmentError("invalid");
}

async function withPrivateFile<A>(
  path: string,
  limit: number,
  read: (file: FileHandle, size: number) => Promise<A>,
): Promise<A> {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink()) throw new FileAttachmentError("invalid");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size > limit ||
      info.nlink !== 1 ||
      (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    ) {
      throw new FileAttachmentError("invalid");
    }
    return await read(handle, info.size);
  } finally {
    await handle.close();
  }
}

function readPrivateBounded(path: string, limit: number): Promise<Buffer> {
  return withPrivateFile(path, limit, async (handle, size) => {
    // A fixed limit-plus-one read also bounds a file that grows after stat.
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length !== size) throw new FileAttachmentError("invalid");
    return bytes.subarray(0, length);
  });
}

interface FileAttachmentTarget {
  readonly attachmentsDir: string;
  readonly threadId: string;
  readonly name: string;
  readonly mimeType: string;
}

const fileIO = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: () => new FileAttachmentError("unavailable"),
  });

/**
 * Keep a single private writer for the whole request. Only the source read
 * is interruptible. A disconnect or deadline must join the in-flight write
 * and close before cleanup, including on Windows where an open file can
 * prevent removal. No metadata or ready handle exists during the transfer.
 */
export function storeFileAttachmentStream(
  input: FileAttachmentTarget & {
    readonly stream: Stream.Stream<Uint8Array, FileAttachmentError>;
    readonly expectedBytes?: number;
    readonly onAllocated?: (id: string) => Effect.Effect<void, FileAttachmentError>;
    readonly onStored?: (id: string) => Effect.Effect<void, FileAttachmentError>;
    readonly onAbort?: (id: string, removed: boolean) => Effect.Effect<void>;
  },
) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const expected = input.expectedBytes;
      if (expected !== undefined && expected > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
        return yield* Effect.fail(new FileAttachmentError("too-large"));
      const id = createAttachmentId(input.threadId);
      if (
        !id ||
        input.threadId.length > 512 ||
        (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0))
      )
        return yield* Effect.fail(new FileAttachmentError("invalid"));

      const paths = fileAttachmentStoragePaths(input.attachmentsDir, id);
      let createdData = false;
      let createdMetadata = false;
      const hash = createHash("sha256");
      let sizeBytes = 0;
      // Register before creating either file, so a crash is reclaimable. A
      // failed reservation (including an id collision) never owns cleanup.
      if (input.onAllocated) yield* input.onAllocated(id);
      return yield* Effect.gen(function* () {
        const data = yield* fileIO(async () => {
          await mkdir(input.attachmentsDir, { recursive: true, mode: 0o700 });
          await verifyRoot(input.attachmentsDir);
          return open(paths.data, "wx", 0o600);
        });
        createdData = true;
        // runForEach awaits every write before requesting another chunk. Count
        // observed bytes even for chunked transfers or a dishonest declaration.
        const receive = input.stream.pipe(
          Stream.runForEach((chunk) => {
            const next = sizeBytes + chunk.byteLength;
            if (next > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
              return Effect.fail(new FileAttachmentError("too-large"));
            if (expected !== undefined && next > expected)
              return Effect.fail(new FileAttachmentError("invalid"));
            return fileIO(async () => {
              await data.writeFile(chunk);
              hash.update(chunk);
              sizeBytes = next;
            }).pipe(Effect.uninterruptible);
          }),
          Effect.timeoutOrElse({
            duration: "5 minutes",
            orElse: () => Effect.fail(new FileAttachmentError("unavailable")),
          }),
        );
        yield* restore(receive).pipe(
          Effect.andThen(() =>
            expected !== undefined && expected !== sizeBytes
              ? Effect.fail(new FileAttachmentError("invalid"))
              : fileIO(() => data.sync()),
          ),
          Effect.onExit(() => fileIO(() => data.close())),
        );
        const attachment = yield* Effect.try({
          try: () =>
            decodeAttachment({
              type: "file",
              id,
              name: normalizeFileAttachmentName(input.name),
              mimeType: normalizeFileAttachmentMimeType(input.mimeType),
              sizeBytes,
            }),
          catch: () => new FileAttachmentError("invalid"),
        });
        yield* fileIO(async () => {
          const metadata = await open(paths.metadata, "wx", 0o600);
          createdMetadata = true;
          try {
            await metadata.writeFile(
              JSON.stringify({
                attachment,
                threadId: input.threadId,
                sha256: hash.digest("hex"),
              }),
            );
            await metadata.sync();
          } finally {
            await metadata.close();
          }
        });
        if (input.onStored) yield* input.onStored(id);
        return attachment;
      }).pipe(
        Effect.onError(() =>
          Effect.gen(function* () {
            // Compensate only names this writer created. If filesystem cleanup
            // fails, the ledger can retry after the writer has closed.
            const removed = yield* Effect.promise(async () => {
              let clean = true;
              for (const path of [createdMetadata && paths.metadata, createdData && paths.data]) {
                if (!path) continue;
                try {
                  await unlink(path);
                } catch (error) {
                  if (
                    !(
                      typeof error === "object" &&
                      error !== null &&
                      "code" in error &&
                      error.code === "ENOENT"
                    )
                  )
                    clean = false;
                }
              }
              return clean;
            });
            if (input.onAbort) yield* input.onAbort(id, removed);
          }),
        ),
      );
    }),
  );
}

/** In-memory callers use the same storage, validation and cleanup as HTTP. */
export async function storeFileAttachment(
  input: FileAttachmentTarget & {
    bytes: Uint8Array;
    onAllocated?: (attachment: { id: string }) => Promise<void>;
  },
): Promise<ChatFileAttachment> {
  const result = await Effect.runPromise(
    storeFileAttachmentStream({
      ...input,
      expectedBytes: input.bytes.byteLength,
      stream: Stream.make(input.bytes),
      onAllocated: (id) => fileIO(async () => input.onAllocated?.({ id })),
    }).pipe(Effect.result),
  );
  if (result._tag === "Failure") throw result.failure;
  return result.success;
}

interface StoredFileRequest {
  readonly attachmentsDir: string;
  readonly attachment: ChatFileAttachment;
  readonly threadId?: string;
}

/** Each view borrows the same buffer and is valid only until its callback
 * returns. Callers may stage bytes privately but must wait for verification
 * to succeed before publishing a copy, a preview or an immutable commitment. */
type VisitChunk = (chunk: Buffer, offset: number) => void | Promise<void>;

export async function digestAttachmentFile(handle: FileHandle, size: number, visit?: VisitChunk) {
  const buffer = Buffer.alloc(Math.min(128 * 1024, size + 1));
  const hash = createHash("sha256");
  let offset = 0;
  // One extra byte detects growth during the read without ever following
  // an unbounded writer. A premature EOF is a failure, even on an empty tail.
  for (;;) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, size + 1 - offset),
      offset,
    );
    if (!bytesRead) break;
    if (offset + bytesRead > size) throw new FileAttachmentError("invalid");
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    if (visit) await visit(chunk, offset);
    offset += bytesRead;
  }
  if (offset !== size) throw new FileAttachmentError("invalid");
  return hash.digest();
}

export async function verifyStoredFileAttachment(input: StoredFileRequest, visit?: VisitChunk) {
  try {
    const attachment = decodeAttachment(input.attachment);
    await verifyRoot(input.attachmentsDir);
    const paths = fileAttachmentStoragePaths(input.attachmentsDir, attachment.id);
    const metadata = decodeMetadata(
      JSON.parse((await readPrivateBounded(paths.metadata, MAX_METADATA_BYTES)).toString("utf8")),
    );
    if (
      metadata.attachment.id !== attachment.id ||
      metadata.attachment.name !== attachment.name ||
      metadata.attachment.mimeType !== attachment.mimeType ||
      metadata.attachment.sizeBytes !== attachment.sizeBytes ||
      (input.threadId !== undefined && metadata.threadId !== input.threadId) ||
      !/^[a-f0-9]{64}$/u.test(metadata.sha256)
    )
      throw new FileAttachmentError("invalid");
    const digest = await withPrivateFile(paths.data, attachment.sizeBytes, (handle, size) => {
      if (size !== attachment.sizeBytes) throw new FileAttachmentError("invalid");
      return digestAttachmentFile(handle, size, visit);
    });
    if (!timingSafeEqual(digest, Buffer.from(metadata.sha256, "hex"))) {
      throw new FileAttachmentError("invalid");
    }
    return { digest, path: paths.data, threadId: metadata.threadId };
  } catch {
    throw new FileAttachmentError("unavailable");
  }
}

/** Materialize only for consumers that need bytes. Previews keep one extra
 * byte for truncation, but still verify the digest of the entire document. */
export async function readStoredFileAttachment(input: StoredFileRequest, previewOnly = false) {
  let bytes: Buffer | undefined;
  const { path, threadId } = await verifyStoredFileAttachment(input, (chunk, offset) => {
    bytes ??= Buffer.alloc(
      previewOnly
        ? Math.min(input.attachment.sizeBytes, MAX_PREVIEW_BYTES + 1)
        : input.attachment.sizeBytes,
    );
    if (offset < bytes.length) chunk.copy(bytes, offset);
  });
  return { bytes: bytes ?? Buffer.alloc(0), path, threadId };
}

export async function readFileAttachmentById(
  attachmentsDir: string,
  id: string,
  previewOnly = false,
) {
  try {
    await verifyRoot(attachmentsDir);
    const paths = fileAttachmentStoragePaths(attachmentsDir, id);
    const metadata = decodeMetadata(
      JSON.parse((await readPrivateBounded(paths.metadata, MAX_METADATA_BYTES)).toString("utf8")),
    );
    if (metadata.attachment.id !== id) throw new FileAttachmentError("invalid");
    return {
      attachment: metadata.attachment,
      ...(await readStoredFileAttachment(
        { attachmentsDir, attachment: metadata.attachment },
        previewOnly,
      )),
    };
  } catch {
    throw new FileAttachmentError("unavailable");
  }
}

/** Bounded metadata-only ownership check for cleanup; never reads document bytes. */
export async function readFileAttachmentOwner(attachmentsDir: string, id: string) {
  try {
    await verifyRoot(attachmentsDir);
    const paths = fileAttachmentStoragePaths(attachmentsDir, id);
    const metadata = decodeMetadata(
      JSON.parse((await readPrivateBounded(paths.metadata, MAX_METADATA_BYTES)).toString("utf8")),
    );
    if (metadata.attachment.id !== id) throw new FileAttachmentError("invalid");
    return metadata.threadId;
  } catch {
    throw new FileAttachmentError("unavailable");
  }
}

/**
 * Used only after the SQL lifecycle ledger has exclusively claimed this exact
 * server-minted id. Unlike upload compensation, failed removal must propagate:
 * retaining the deleting row makes cleanup retryable after a crash or I/O error.
 */
export async function removeClaimedFileAttachment(attachmentsDir: string, id: string) {
  const paths = fileAttachmentStoragePaths(attachmentsDir, id);
  await verifyRoot(attachmentsDir);
  for (const path of [paths.data, paths.metadata]) {
    try {
      await unlink(path);
    } catch (error) {
      if (
        !(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
      ) {
        throw new FileAttachmentError("unavailable");
      }
    }
  }
}

/** Pure inert preview, never HTML/Markdown interpretation, scripts, or external resources. */
export function previewFileAttachment(
  bytes: Uint8Array,
): { text: string; truncated: boolean } | null {
  const slice = bytes.subarray(0, MAX_PREVIEW_BYTES);
  if (slice.includes(0)) return null;
  try {
    const truncated = bytes.length > MAX_PREVIEW_BYTES;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(slice, { stream: truncated });
    if (
      Array.from(text).some((character) => {
        const code = character.codePointAt(0)!;
        return code < 32 && code !== 9 && code !== 10 && code !== 13;
      })
    )
      return null;
    return { text: text.replace(/[\p{Cf}]/gu, ""), truncated };
  } catch {
    return null;
  }
}
