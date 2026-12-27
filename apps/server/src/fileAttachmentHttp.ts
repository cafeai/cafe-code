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
  storeFileAttachmentStream,
} from "./fileAttachmentStore.ts";
import {
  abortFileAttachmentUpload,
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

const assertThreadAvailable = (sql: SqlClient.SqlClient, threadId: string) =>
  Effect.gen(function* () {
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
      yield* assertThreadAvailable(sql, metadata.threadId);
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
            const expectedBytes = declared === undefined ? undefined : Number(declared);
            const stream = request.stream.pipe(
              Stream.mapError(() => new FileAttachmentError("invalid")),
            );
            const mimeType = request.headers["content-type"] ?? "application/octet-stream";
            if (!native) {
              const attachment = yield* storeFileAttachmentStream({
                ...metadata,
                attachmentsDir: config.attachmentsDir,
                stream,
                mimeType,
                ...(expectedBytes !== undefined ? { expectedBytes } : {}),
                onAllocated: (id) =>
                  Effect.gen(function* () {
                    yield* registerFileAttachmentUpload(sql, {
                      attachmentId: id,
                      threadId: metadata.threadId,
                      nowMs: yield* Clock.currentTimeMillis,
                    });
                  }).pipe(Effect.mapError(encryptedUnavailable)),
                onAbort: (id, removed) => abortFileAttachmentUpload(sql, id, removed),
                // Do not hold a transaction across network or disk I/O. A
                // deletion or private-owner transition during the stream must
                // still prevent publication and compensate both private files.
                onStored: (id) =>
                  sql
                    .withTransaction(
                      Effect.gen(function* () {
                        yield* assertThreadAvailable(sql, metadata.threadId);
                        yield* validateStorage;
                        yield* publishFileAttachmentUpload(
                          sql,
                          id,
                          yield* Clock.currentTimeMillis,
                          provisional,
                        );
                      }),
                    )
                    .pipe(Effect.mapError(encryptedUnavailable)),
              });
              return uploaded(attachment, provisional);
            }

            // The private native store seals one small message in memory.
            // Never spill these bytes into the ordinary disk writer. Bound
            // the buffer even when Content-Length is absent, and require the
            // observed length to match before creating an encrypted owner.
            if (!instanceId || !contentScope) return yield* Effect.fail(encryptedUnavailable());
            const buffer = new Uint8Array(expectedBytes ?? ASTREA_FILE_LIMIT);
            let length = 0;
            yield* stream.pipe(
              Stream.runForEach((chunk) => {
                if (length + chunk.length > ASTREA_FILE_LIMIT)
                  return Effect.fail(new FileAttachmentError("too-large"));
                if (length + chunk.length > buffer.length)
                  return Effect.fail(new FileAttachmentError("invalid"));
                buffer.set(chunk, length);
                length += chunk.length;
                return Effect.void;
              }),
              Effect.timeoutOrElse({
                duration: "60 seconds",
                orElse: () => Effect.fail(encryptedUnavailable()),
              }),
            );
            if (expectedBytes !== undefined && length !== expectedBytes)
              return yield* Effect.fail(new FileAttachmentError("invalid"));
            yield* assertThreadAvailable(sql, metadata.threadId);
            const store = yield* ownAstreaThread(
              sql,
              metadata.threadId,
              instanceId,
              contentScope,
            ).pipe(Effect.mapError(encryptedUnavailable));
            const attachment = yield* storeAstreaAttachment(sql, metadata.threadId, store, {
              type: "file",
              name: metadata.name,
              bytes: buffer.subarray(0, length),
              provisional,
              mimeType,
            }).pipe(Effect.mapError(encryptedUnavailable));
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
      yield* assertThreadAvailable(sql, threadId);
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
              try: () =>
                readFileAttachmentById(
                  config.attachmentsDir,
                  id,
                  url.value.searchParams.get("preview") === "text",
                ),
              catch: () => new FileAttachmentError("unavailable"),
            }),
      () =>
        Effect.sync(() => {
          activeReads -= 1;
        }),
    );
    yield* assertThreadAvailable(sql, stored.threadId);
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
