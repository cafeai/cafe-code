import { CHAT_IMAGES_PATH, CHAT_VIDEOS_PATH } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { readGeneratedAstreaMedia } from "../provider/astreaGeneratedMedia.ts";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { ServerAuth } from "../auth/Services/ServerAuth.ts";
import { respondToAuthError } from "../auth/http.ts";
import { browserApiCorsHeaders } from "../httpCors.ts";
import { ChatImages } from "./service.ts";

const headers = {
  ...browserApiCorsHeaders,
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
};
const refuse = (status: number) => HttpServerResponse.empty({ status, headers });
type Media = typeof ChatImages.Service;

/** Both kinds share authentication, ownership input and failure handling. Each
 * has its own admission count, so a long video cannot make images fail. */
const mediaRequest = <E, R>(
  kind: "image" | "video",
  serve: (
    media: Media,
    owner: { threadId: string; messageId: string; source: string | null },
    params: URLSearchParams,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) => {
  let activeReads = 0;
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Guests already have read-only chat access. Both cookie and saved-server
    // bearer sessions use the same authenticated transport and ownership query.
    yield* (yield* ServerAuth).authenticateHttpRequest(request);
    const url = HttpServerRequest.toURL(request);
    if (Option.isNone(url)) return refuse(400);
    const { searchParams } = url.value;
    const threadId = searchParams.get("threadId");
    const messageId = searchParams.get("messageId");
    const source = searchParams.get("source");
    if (!threadId || !messageId || threadId.length > 512 || messageId.length > 1024)
      return refuse(400);
    if (source !== null && source.length > 32_768) return refuse(400);
    const offset = kind === "video" && source !== null ? (searchParams.get("offset") ?? "") : "0";
    if (!/^\d{1,9}$/u.test(offset)) return refuse(400);
    if (activeReads >= 4) return refuse(429);
    activeReads++;
    return yield* Effect.gen(function* () {
      const database = yield* Effect.serviceOption(SqlClient.SqlClient);
      if (Option.isSome(database)) {
        const native = yield* readGeneratedAstreaMedia(database.value, {
          threadId,
          messageId,
          source,
          kind,
          offset: Number(offset),
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (native === null) return refuse(404);
        if (native)
          return native.kind === "manifest"
            ? HttpServerResponse.jsonUnsafe(native.metadata, { headers })
            : HttpServerResponse.uint8Array(native.bytes, {
                contentType: native.metadata.mimeType,
                headers,
              });
      }
      return yield* serve(yield* ChatImages, { threadId, messageId, source }, searchParams);
    }).pipe(
      Effect.catch(() => Effect.succeed(refuse(503))),
      Effect.ensuring(
        Effect.sync(() => {
          activeReads--;
        }),
      ),
    );
  }).pipe(Effect.catchTag("AuthError", respondToAuthError));
};

export const handleChatImageRequest = mediaRequest(
  "image",
  (images, { threadId, messageId, source }) =>
    Effect.gen(function* () {
      if (source === null) {
        // An image can be visible before the reply finishes. Resolve complete
        // nodes from the current saved text here, without putting a parser on
        // the token path or accepting a client-supplied file to publish.
        yield* images.publish(threadId, messageId);
        return HttpServerResponse.jsonUnsafe(yield* images.manifest(threadId, messageId), {
          headers,
        });
      }
      const image = yield* images.read(threadId, messageId, source);
      return image
        ? HttpServerResponse.uint8Array(image.bytes, {
            contentType: image.metadata.mimeType,
            headers,
          })
        : refuse(404);
    }),
);

export const handleChatVideoRequest = mediaRequest(
  "video",
  (media, { threadId, messageId, source }, params) =>
    Effect.gen(function* () {
      if (source === null) {
        yield* media.publishVideos(threadId, messageId);
        return HttpServerResponse.jsonUnsafe(yield* media.videoManifest(threadId, messageId), {
          headers,
        });
      }
      const offset = params.get("offset") ?? "";
      if (!/^\d{1,9}$/u.test(offset)) return refuse(400);
      const part = yield* media.readVideoPart(threadId, messageId, source, Number(offset));
      return part
        ? HttpServerResponse.uint8Array(part.bytes, {
            contentType: part.metadata.mimeType,
            headers,
          })
        : refuse(404);
    }),
);
export const chatImageRouteLayer = HttpRouter.add("GET", CHAT_IMAGES_PATH, handleChatImageRequest);
export const chatVideoRouteLayer = HttpRouter.add("GET", CHAT_VIDEOS_PATH, handleChatVideoRequest);
