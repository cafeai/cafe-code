import {
  CHAT_IMAGE_MAX_PER_MESSAGE,
  CHAT_VIDEO_PART_BYTES,
  ChatImageMetadata,
  ChatVideoMetadata,
  ThreadId,
  type TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import { computeAttachmentContentSha256 } from "../attachmentContentCommitment.ts";
import { AstreaContentError, type AstreaContent } from "./astreaContent.ts";
import { openAstreaOwner, readAstreaOwner } from "./astreaPrivacy.ts";
import { historyDigest } from "./nativeHistory.ts";

const unavailable = () => new AstreaContentError();
const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));
const Dimension = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 1, maximum: 16384 }),
);
const Descriptor = Schema.Struct({
  callId: Id,
  sha256: Hash,
  mimeType: Schema.String.check(Schema.isMaxLength(64)),
  width: Dimension,
  height: Dimension,
});
const decodeToolOutput = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionId: Schema.String,
    update: Schema.Struct({
      sessionUpdate: Schema.Literal("tool_call_update"),
      toolCallId: Id,
      rawOutput: Schema.Struct({
        imageResource: Schema.optional(Descriptor),
        videoResource: Schema.optional(Descriptor),
      }),
    }),
  }),
);
const Resource = Schema.Struct({ kind: Schema.Literals(["image", "video"]), id: Id, sha256: Hash });
const Response = Schema.Struct({
  threadId: Id,
  resource: Resource,
  byteLength: Schema.Number,
  mimeType: Schema.String,
  sha256: Hash,
  data: Schema.optional(Schema.String.check(Schema.isMaxLength(6 * 1024 * 1024))),
  offset: Schema.optional(Schema.Number),
});
const Entry = Schema.Struct({
  resource: Resource,
  metadata: Schema.Union([ChatImageMetadata, ChatVideoMetadata]),
});
const Manifest = Schema.fromJsonString(
  Schema.Array(Entry).check(Schema.isMaxLength(CHAT_IMAGE_MAX_PER_MESSAGE)),
);
const encodeManifest = Schema.encodeSync(Manifest);
const decodeManifest = Schema.decodeUnknownEffect(Manifest);
const decodeEntryMetadata = Schema.decodeUnknownEffect(Entry.fields.metadata);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeResponse = Schema.decodeUnknownEffect(Response);
type Sql = SqlClient.SqlClient;
type Entry = typeof Entry.Type;
type Resource = typeof Resource.Type;
type Locator = { readonly threadId: string; readonly creationId: string };
export interface AstreaGeneratedMedia {
  readonly resource: Resource;
  readonly width: number;
  readonly height: number;
  readonly mimeType: string;
}
const suffixes = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["video/mp4", "mp4"],
  ["video/quicktime", "mov"],
  ["video/webm", "webm"],
]);

// ACP delivers descriptors on individual tool_call_update notifications. Use
// only the fresh rawOutput, never merged state (also present on completion).
export function generatedAstreaMedia(
  nativeId: string,
  raw: unknown,
): AstreaGeneratedMedia | undefined {
  const parsed = decodeToolOutput(raw);
  if (Option.isNone(parsed) || parsed.value.sessionId !== nativeId) return;
  const {
    toolCallId,
    rawOutput: { imageResource, videoResource },
  } = parsed.value.update;
  if (!!imageResource === !!videoResource) return;
  const value = imageResource ?? videoResource;
  const kind = imageResource ? "image" : "video";
  if (
    !value ||
    value.callId !== toolCallId ||
    !suffixes.has(value.mimeType) ||
    !value.mimeType.startsWith(kind + "/") ||
    value.width * value.height > 40_000_000
  )
    return;
  return {
    resource: { kind, id: value.callId, sha256: value.sha256 },
    mimeType: value.mimeType,
    width: value.width,
    height: value.height,
  };
}

const activeBinding = (sql: Sql, threadId: ThreadId, messageId?: string) =>
  Effect.gen(function* () {
    const [row] = yield* sql<Locator>`
      SELECT b.native_id AS threadId,b.creation_id AS creationId FROM astrea_thread_bindings b
      JOIN projection_threads t ON t.thread_id=b.thread_id AND t.deleted_at IS NULL
      JOIN astrea_content_owners o ON o.thread_id=b.thread_id AND o.instance_id=b.instance_id
        AND o.profile_id=b.profile_id AND o.account_key=b.account_key
      JOIN provider_native_history h ON h.thread_id=b.thread_id AND h.instance_id=b.instance_id
        AND h.native_id=b.native_id AND h.driver='axiom' AND h.account=b.account_key AND h.owned=1 AND h.claimed=0
      WHERE b.thread_id=${threadId} AND (${messageId ?? null} IS NULL OR EXISTS(
        SELECT 1 FROM projection_thread_messages m WHERE m.thread_id=b.thread_id
          AND m.message_id=${messageId ?? null} AND m.role='assistant'))`.pipe(
      Effect.mapError(unavailable),
    );
    if (!row) return yield* unavailable();
    return row;
  });

const mediaRecord = (messageId: string) =>
  "generated." + historyDigest(["astrea-media-v1", messageId]);
const mediaSource = (messageId: string, resource: Resource, mimeType: string) =>
  "/astrea-media/" +
  historyDigest(["astrea-source-v1", messageId, resource.kind, resource.id, resource.sha256]) +
  "." +
  suffixes.get(mimeType);

const requestMedia = (
  store: AstreaContent,
  binding: Locator,
  resource: Resource,
  action: { kind: "metadata" } | { kind: "read"; offset: number; length: number },
) =>
  Effect.gen(function* () {
    const response = yield* store
      .media({ ...binding, resource, action })
      .pipe(Effect.flatMap(decodeResponse), Effect.mapError(unavailable));
    if (
      response.threadId !== binding.threadId ||
      response.resource.kind !== resource.kind ||
      response.resource.id !== resource.id ||
      response.resource.sha256 !== resource.sha256 ||
      response.sha256 !== resource.sha256 ||
      (action.kind === "metadata"
        ? response.offset !== undefined || response.data !== undefined
        : response.offset !== action.offset || !response.data)
    )
      return yield* unavailable();
    return response;
  });

// A dedicated item makes ownership unambiguous even when a turn contains
// reasoning, tool calls and multiple streamed assistant segments. Ingestion
// names the first segment of an item "assistant:<itemId>".
export const publishAstreaMedia = (
  sql: Sql,
  threadId: ThreadId,
  nativeId: string,
  turn: TurnId,
  media: readonly AstreaGeneratedMedia[],
) =>
  Effect.gen(function* () {
    if (!media.length || media.length > CHAT_IMAGE_MAX_PER_MESSAGE) return yield* unavailable();
    const owner = yield* readAstreaOwner(sql, threadId);
    const binding = yield* activeBinding(sql, threadId);
    if (!owner || binding.threadId !== nativeId) return yield* unavailable();
    const store = yield* openAstreaOwner(sql, owner);
    const itemId = "astrea-media_" + historyDigest(["astrea-media-item-v1", threadId, turn]);
    const messageId = "assistant:" + itemId;
    const entries: Entry[] = [];
    for (const { resource, mimeType, width, height } of media) {
      const response = yield* requestMedia(store, binding, resource, { kind: "metadata" });
      if (response.mimeType !== mimeType) return yield* unavailable();
      const metadata = yield* decodeEntryMetadata({
        source: mediaSource(messageId, resource, mimeType),
        mimeType,
        width,
        height,
        sizeBytes: response.byteLength,
      }).pipe(Effect.mapError(unavailable));
      entries.push({ resource, metadata });
    }
    yield* store.put(threadId, [
      {
        id: mediaRecord(messageId),
        expectedRevision: 0,
        value: { kind: "json", data: encodeManifest(entries) },
      },
    ]);
    yield* activeBinding(sql, threadId);
    return {
      itemId,
      text: entries
        .map(
          ({ resource, metadata }) => "![Generated " + resource.kind + "](" + metadata.source + ")",
        )
        .join("\n\n"),
    };
  });

export const readGeneratedAstreaMedia = (
  sql: Sql,
  input: {
    readonly threadId: string;
    readonly messageId: string;
    readonly source: string | null;
    readonly kind: "image" | "video";
    readonly offset: number;
  },
) =>
  Effect.gen(function* () {
    const { messageId, source, kind, offset } = input;
    const threadId = yield* decodeThreadId(input.threadId).pipe(Effect.mapError(unavailable));
    const owner = yield* readAstreaOwner(sql, threadId);
    if (!owner) return undefined;
    if (!/^assistant:astrea-media_[a-f0-9]{64}$/u.test(messageId)) {
      if (source !== null) return yield* unavailable();
      return { kind: "manifest" as const, metadata: [] };
    }
    const binding = yield* activeBinding(sql, threadId, messageId);
    const store = yield* openAstreaOwner(sql, owner);
    const [record] = yield* store.get(threadId, [mediaRecord(messageId)]);
    if (record?.value?.kind !== "json" || record.revision !== 1) return yield* unavailable();
    const entries = yield* decodeManifest(record.value.data).pipe(Effect.mapError(unavailable));
    if (
      entries.some(
        ({ resource, metadata }) =>
          !metadata.mimeType.startsWith(resource.kind + "/") ||
          metadata.width * metadata.height > 40_000_000 ||
          metadata.source !== mediaSource(messageId, resource, metadata.mimeType),
      )
    )
      return yield* unavailable();
    const matching = entries.filter((entry) => entry.resource.kind === kind);
    if (source === null) {
      yield* activeBinding(sql, threadId, messageId);
      return { kind: "manifest" as const, metadata: matching.map((entry) => entry.metadata) };
    }
    const entry = matching.find((entry) => entry.metadata.source === source);
    if (
      !entry ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset >= entry.metadata.sizeBytes ||
      (kind === "image" && offset !== 0)
    )
      return yield* unavailable();
    const { resource, metadata } = entry;
    const size =
      kind === "image"
        ? metadata.sizeBytes
        : Math.min(CHAT_VIDEO_PART_BYTES, metadata.sizeBytes - offset);
    const bytes = Buffer.alloc(size);
    for (let position = 0; position < size; position += CHAT_VIDEO_PART_BYTES) {
      const length = Math.min(size - position, CHAT_VIDEO_PART_BYTES);
      const chunk = yield* requestMedia(store, binding, resource, {
        kind: "read",
        offset: offset + position,
        length,
      });
      if (
        chunk.mimeType !== metadata.mimeType ||
        chunk.byteLength !== metadata.sizeBytes ||
        !chunk.data
      )
        return yield* unavailable();
      const part = Buffer.from(chunk.data, "base64");
      if (part.length !== length || part.toString("base64") !== chunk.data)
        return yield* unavailable();
      bytes.set(part, position);
    }
    if (size === metadata.sizeBytes && computeAttachmentContentSha256(bytes) !== resource.sha256)
      return yield* unavailable();
    yield* activeBinding(sql, threadId, messageId);
    return { kind: "bytes" as const, metadata, bytes };
  });
