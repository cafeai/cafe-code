import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ProviderInstanceId,
  ThreadId,
} from "@cafecode/contracts";
import { ownAstreaThread } from "./provider/astreaPrivacy.ts";
import {
  ASTREA_FILE_LIMIT,
  astreaAttachmentInstance,
  cleanupAstreaAttachments,
  discardAstreaAttachment,
  isAstreaHandle,
  privateLegacyAttachment,
  readAstreaAttachment,
  retainAstreaAttachment,
  storeAstreaAttachment,
} from "./provider/astreaMedia.ts";
import { ServerAuth, AuthError } from "./auth/Services/ServerAuth.ts";
import { respondToAuthError } from "./auth/http.ts";
import { ServerConfig } from "./config.ts";
import { browserApiCorsHeaders } from "./httpCors.ts";
import {
  FileAttachmentError,
  previewFileAttachment,
  readFileAttachmentById,
  readFileAttachmentOwner,
  removeNewFileAttachment,
  storeFileAttachment,
} from "./fileAttachmentStore.ts";
import {
  cleanupFileAttachmentUploads,
  FILE_ATTACHMENT_CLEANUP_INTERVAL_MS,
  discardFileAttachmentUpload,
  publishFileAttachmentUpload,
  registerFileAttachmentUpload,
  retainFileAttachmentUpload,
} from "./fileAttachmentLifecycle.ts";

const headers = {
  ...browserApiCorsHeaders,
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "access-control-expose-headers": "x-cafe-attachment-lifecycle",
};
// Admission is process-owned, not connection-owned. A reconnect must not bypass
// the memory bound while old HTTP bodies are still arriving.
let activeUploads = 0;
const MAX_ACTIVE_UPLOADS = 4;
let activeReads = 0;
const MAX_ACTIVE_READS = 4;

const owner = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const session = yield* (yield* ServerAuth).authenticateHttpRequest(request);
  if (session.role !== "owner")
    return yield* new AuthError({ message: "Owner access required.", status: 403 });
});

const assertThreadAvailable = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const deleted =
      yield* sql`SELECT thread_id FROM hard_deleted_threads WHERE thread_id = ${threadId} LIMIT 1`;
    if (deleted.length) return yield* Effect.fail(new FileAttachmentError("unavailable"));
  });

const respondToFileError = (error: FileAttachmentError, native = false) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      {
        error: error.code,
        message:
          native && error.code === "too-large"
            ? "AstreaAI files must be 10 MiB or smaller."
            : error.message,
      },
      {
        status:
          error.code === "too-large"
            ? 413
            : error.code === "busy"
              ? 429
              : error.code === "unavailable"
                ? 404
                : 400,
        headers,
      },
    ),
  );

const encryptedUnavailable = () => new FileAttachmentError("unavailable");
const uploaded = (attachment: unknown, provisional: boolean) =>
  HttpServerResponse.jsonUnsafe(attachment, {
    status: 201,
    headers: provisional
      ? { ...headers, "x-cafe-attachment-lifecycle": "provisional-v1" }
      : headers,
  });

const decodeThreadId = Schema.decodeUnknownSync(ThreadId);
const parseThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeInstanceId = Schema.decodeUnknownSync(ProviderInstanceId);
const uploadRoute = (native: boolean) =>
  HttpRouter.add(
    "POST",
    native ? "/api/astrea-attachments" : "/api/attachments",
    Effect.gen(function* () {
      yield* owner;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const config = yield* ServerConfig;
      const sql = yield* SqlClient.SqlClient;
      // Opt-in keeps old browser versions/legacy uploads protected. New clients
      // must receive a retain acknowledgement before persisting a ready handle.
      const provisional = request.headers["x-cafe-attachment-lifecycle"] === "provisional-v1";
      const metadata = yield* Effect.try({
        try: () => ({
          threadId: decodeThreadId(decodeURIComponent(request.headers["x-cafe-thread-id"] ?? "")),
          name: decodeURIComponent(request.headers["x-cafe-attachment-name"] ?? ""),
        }),
        catch: () => new FileAttachmentError("invalid"),
      });
      const contentScope = request.headers["x-cafe-content-scope"];
      const instanceId = native
        ? yield* Effect.try({
            try: () =>
              decodeInstanceId(
                decodeURIComponent(request.headers["x-cafe-provider-instance"] ?? ""),
              ),
            catch: encryptedUnavailable,
          })
        : undefined;
      const limit = native ? ASTREA_FILE_LIMIT : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
      if (
        !metadata.threadId.trim() ||
        metadata.threadId.length > 512 ||
        !metadata.name ||
        metadata.name.length > 2048
      ) {
        return yield* Effect.fail(new FileAttachmentError("invalid"));
      }
      const declared = request.headers["content-length"];
      if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > limit)) {
        return yield* Effect.fail(new FileAttachmentError("too-large"));
      }
      yield* assertThreadAvailable(metadata.threadId);
      const validateStorage = Effect.gen(function* () {
        if (native) {
          if (!instanceId || !contentScope) return yield* Effect.fail(encryptedUnavailable());
        } else if (
          contentScope !== undefined ||
          request.headers["x-cafe-provider-instance"] !== undefined ||
          (yield* astreaAttachmentInstance(sql, metadata.threadId).pipe(
            Effect.mapError(encryptedUnavailable),
          ))
        ) {
          return yield* Effect.fail(encryptedUnavailable());
        }
      });
      yield* validateStorage;
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() =>
          activeUploads >= MAX_ACTIVE_UPLOADS
            ? Effect.fail(new FileAttachmentError("busy"))
            : Effect.sync(() => {
                activeUploads += 1;
              }),
        ),
        () =>
          Effect.gen(function* () {
            // Do not trust Content-Length and do not call arrayBuffer(), which can
            // buffer an unbounded chunked body before the application checks it.
            const collected = yield* request.stream.pipe(
              Stream.runFoldEffect(
                () => ({ chunks: [] as Uint8Array[], length: 0 }),
                (state, chunk) =>
                  state.length + chunk.byteLength > limit
                    ? Effect.fail(new FileAttachmentError("too-large"))
                    : Effect.sync(() => {
                        state.chunks.push(chunk);
                        state.length += chunk.byteLength;
                        return state;
                      }),
              ),
              Effect.mapError((error) =>
                error instanceof FileAttachmentError ? error : new FileAttachmentError("invalid"),
              ),
              Effect.timeoutOrElse({
                duration: "60 seconds",
                orElse: () => Effect.fail(new FileAttachmentError("unavailable")),
              }),
            );
            const bytes = new Uint8Array(collected.length);
            let offset = 0;
            for (const chunk of collected.chunks) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
            yield* assertThreadAvailable(metadata.threadId);
            yield* validateStorage;
            if (native) {
              if (!instanceId || !contentScope) return yield* Effect.fail(encryptedUnavailable());
              const store = yield* ownAstreaThread(
                sql,
                metadata.threadId,
                instanceId,
                contentScope,
              ).pipe(Effect.mapError(encryptedUnavailable));
              const attachment = yield* storeAstreaAttachment(sql, metadata.threadId, store, {
                type: "file",
                name: metadata.name,
                bytes,
                provisional,
                mimeType: request.headers["content-type"] ?? "application/octet-stream",
              }).pipe(Effect.mapError(encryptedUnavailable));
              return uploaded(attachment, provisional);
            }
            // Once bounded bytes have been collected, publication and the final
            // tombstone check are one short commit section. Node filesystem
            // promises are not cancelled by an Effect interruption: otherwise a
            // disconnected client could release admission while a late metadata
            // write escapes the deletion check and recreates a deleted upload.
            const attachment = yield* Effect.gen(function* () {
              const allocatedAt = yield* Clock.currentTimeMillis;
              const published = yield* Effect.tryPromise({
                try: () =>
                  storeFileAttachment({
                    attachmentsDir: config.attachmentsDir,
                    ...metadata,
                    mimeType: request.headers["content-type"] ?? "application/octet-stream",
                    bytes,
                    ...(provisional
                      ? {
                          onAllocated: (attachment: { id: string }) =>
                            Effect.runPromise(
                              registerFileAttachmentUpload(sql, {
                                attachmentId: attachment.id,
                                threadId: metadata.threadId,
                                nowMs: allocatedAt,
                              }).pipe(Effect.asVoid),
                            ),
                        }
                      : {}),
                  }),
                catch: (error) =>
                  error instanceof FileAttachmentError
                    ? error
                    : new FileAttachmentError("unavailable"),
              });
              if (provisional)
                yield* publishFileAttachmentUpload(
                  sql,
                  published.id,
                  yield* Clock.currentTimeMillis,
                );
              yield* assertThreadAvailable(metadata.threadId).pipe(
                Effect.andThen(validateStorage),
                Effect.tapError(() =>
                  Effect.promise(() => removeNewFileAttachment(config.attachmentsDir, published)),
                ),
              );
              return published;
            }).pipe(Effect.uninterruptible);
            return uploaded(attachment, provisional);
          }),
        () =>
          Effect.sync(() => {
            activeUploads -= 1;
          }),
      );
    }).pipe(
      Effect.catchTag("AuthError", respondToAuthError),
      Effect.catchTag("FileAttachmentError", (error) => respondToFileError(error, native)),
      Effect.catchTag("SqlError", () => respondToFileError(new FileAttachmentError("unavailable"))),
    ),
  );

export const fileAttachmentUploadRouteLayer = Layer.merge(uploadRoute(false), uploadRoute(true));

const fileAttachmentLifecycleRouteLayer = HttpRouter.add(
  "POST",
  "/api/attachments/:id/:action",
  Effect.gen(function* () {
    yield* owner;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) return yield* Effect.fail(new FileAttachmentError("invalid"));
    const [id, action, extra] = url.value.pathname.slice("/api/attachments/".length).split("/");
    const threadId = yield* Effect.try({
      try: () => decodeURIComponent(request.headers["x-cafe-thread-id"] ?? ""),
      catch: () => new FileAttachmentError("invalid"),
    });
    if (
      !id ||
      extra !== undefined ||
      !threadId ||
      threadId.length > 512 ||
      (action !== "retain" && action !== "discard")
    ) {
      return yield* Effect.fail(new FileAttachmentError("invalid"));
    }
    if (isAstreaHandle(id)) {
      const thread = yield* parseThreadId(threadId).pipe(Effect.mapError(encryptedUnavailable));
      if (action === "retain") {
        yield* readAstreaAttachment(sql, id, thread).pipe(Effect.mapError(encryptedUnavailable));
        yield* retainAstreaAttachment(sql, thread, id).pipe(Effect.mapError(encryptedUnavailable));
      } else
        yield* discardAstreaAttachment(sql, thread, id).pipe(Effect.mapError(encryptedUnavailable));
    } else if (action === "retain") {
      yield* retainFileAttachmentUpload(sql, { attachmentId: id, threadId });
      const actualOwner = yield* Effect.tryPromise({
        try: () => readFileAttachmentOwner(config.attachmentsDir, id),
        catch: () => new FileAttachmentError("unavailable"),
      });
      if (actualOwner !== threadId)
        return yield* Effect.fail(new FileAttachmentError("unavailable"));
      yield* assertThreadAvailable(threadId);
    } else {
      yield* discardFileAttachmentUpload(sql, {
        attachmentId: id,
        threadId,
        attachmentsDir: config.attachmentsDir,
      });
    }
    return HttpServerResponse.empty({ status: 204, headers });
  }).pipe(
    Effect.catchTag("AuthError", respondToAuthError),
    Effect.catchTag("FileAttachmentError", respondToFileError),
    Effect.catchTag("SqlError", () => respondToFileError(new FileAttachmentError("unavailable"))),
  ),
);

// One worker per server scope, not per request. Cleanup is deliberately off the
// upload/token/startup critical paths; SQL CAS makes overlapping backends safe.
const fileAttachmentCleanupLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      yield* Effect.sleep(30_000);
      while (true) {
        yield* cleanupFileAttachmentUploads(sql, {
          attachmentsDir: config.attachmentsDir,
          nowMs: yield* Clock.currentTimeMillis,
        }).pipe(
          Effect.catchCause(() => Effect.logWarning("provisional attachment cleanup deferred")),
        );
        yield* cleanupAstreaAttachments(sql, yield* Clock.currentTimeMillis).pipe(Effect.ignore);
        yield* Effect.sleep(FILE_ATTACHMENT_CLEANUP_INTERVAL_MS);
      }
    }).pipe(Effect.forkScoped);
  }),
);

export const fileAttachmentReadRouteLayer = HttpRouter.add(
  "GET",
  "/api/attachments/*",
  Effect.gen(function* () {
    yield* owner;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig;
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) return yield* Effect.fail(new FileAttachmentError("invalid"));
    const id = url.value.pathname.slice("/api/attachments/".length);
    const sql = yield* SqlClient.SqlClient;
    if (!isAstreaHandle(id) && (yield* privateLegacyAttachment(sql, id)))
      return yield* Effect.fail(encryptedUnavailable());
    // Bound simultaneous disk reads and SHA-256 work as well as uploads. This
    // gate is shared across clients, including a client that has reconnected.
    const stored = yield* Effect.acquireUseRelease(
      Effect.suspend(() =>
        activeReads >= MAX_ACTIVE_READS
          ? Effect.fail(new FileAttachmentError("busy"))
          : Effect.sync(() => {
              activeReads += 1;
            }),
      ),
      (): Effect.Effect<
        {
          readonly bytes: Uint8Array;
          readonly threadId: string;
          readonly attachment: { readonly name: string };
        },
        FileAttachmentError
      > =>
        isAstreaHandle(id)
          ? readAstreaAttachment(sql, id).pipe(
              Effect.flatMap((stored) =>
                stored.attachment.type === "file"
                  ? Effect.succeed({ ...stored, attachment: stored.attachment })
                  : Effect.fail(encryptedUnavailable()),
              ),
              Effect.mapError(encryptedUnavailable),
            )
          : Effect.tryPromise({
              try: () => readFileAttachmentById(config.attachmentsDir, id),
              catch: () => new FileAttachmentError("unavailable"),
            }),
      () =>
        Effect.sync(() => {
          activeReads -= 1;
        }),
    );
    yield* assertThreadAvailable(stored.threadId);
    if (!isAstreaHandle(id)) {
      const hidden =
        yield* sql`SELECT 1 FROM astrea_content_owners WHERE thread_id=${stored.threadId}`.pipe(
          Effect.mapError(encryptedUnavailable),
        );
      if (hidden.length) return yield* Effect.fail(encryptedUnavailable());
    }
    if (url.value.searchParams.get("preview") === "text") {
      return HttpServerResponse.jsonUnsafe(previewFileAttachment(stored.bytes), { headers });
    }
    return HttpServerResponse.uint8Array(stored.bytes, {
      contentType: "application/octet-stream",
      headers: {
        ...headers,
        "content-disposition": `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(stored.attachment.name).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  }).pipe(
    Effect.catchTag("AuthError", respondToAuthError),
    Effect.catchTag("FileAttachmentError", respondToFileError),
  ),
);

export const fileAttachmentRouteLayer = Layer.mergeAll(
  fileAttachmentUploadRouteLayer,
  fileAttachmentReadRouteLayer,
  fileAttachmentLifecycleRouteLayer,
  fileAttachmentCleanupLayer,
);
