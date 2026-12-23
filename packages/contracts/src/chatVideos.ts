import * as Schema from "effect/Schema";

export const CHAT_VIDEOS_PATH = "/api/chat-videos";
export const CHAT_VIDEO_MAX_BYTES = 64 * 1024 * 1024;
/** One response body. Viewers request a large video as consecutive parts, so
 * no backend, relay or renderer read ever holds the whole file at once. */
export const CHAT_VIDEO_PART_BYTES = 4 * 1024 * 1024;
/** Both ends route by this suffix; the server still identifies the actual
 * container from its bytes before publishing anything. */
export const CHAT_VIDEO_SOURCE_PATTERN = /\.(?:mp4|m4v|mov|webm)$/iu;
export const ChatVideoMetadata = Schema.Struct({
  source: Schema.String,
  mimeType: Schema.Literals(["video/mp4", "video/quicktime", "video/webm"]),
  width: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 16_384 })),
  height: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 16_384 })),
  sizeBytes: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: CHAT_VIDEO_MAX_BYTES }),
  ),
});
export type ChatVideoMetadata = typeof ChatVideoMetadata.Type;
export const ChatVideoManifest = Schema.Array(ChatVideoMetadata);
