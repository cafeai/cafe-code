import * as Schema from "effect/Schema";

export const CHAT_FILES_PATH = "/api/chat-files";
export const CHAT_FILE_MAX_BYTES = 64 * 1024 * 1024;
export const CHAT_FILE_PART_BYTES = 4 * 1024 * 1024;
const bounded = (maximum: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

// Metadata is the only operation until the user chooses an action. A part
// always names the precise revision seen in that first response. Neither an
// absolute path nor a revision alone ever grants access to workspace bytes.
export const ChatFileRequest = Schema.Struct({
  threadId: bounded(512),
  messageId: bounded(1024),
  source: bounded(32768),
  part: Schema.optionalKey(
    Schema.Struct({
      revision,
      offset: Schema.Number.check(
        Schema.isInt(),
        Schema.isBetween({ minimum: 0, maximum: CHAT_FILE_MAX_BYTES - 1 }),
      ),
    }),
  ),
});
export type ChatFileRequest = typeof ChatFileRequest.Type;
export const ChatFileInfo = Schema.Struct({
  path: bounded(32768),
  name: bounded(1024),
  // Older servers omit this. Only an explicit Full access snapshot permits
  // interactive workspace HTML, and its revision binds the same policy.
  fullAccess: Schema.optionalKey(Schema.Boolean),
  sizeBytes: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  revision,
  line: Schema.NullOr(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  column: Schema.NullOr(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
});
export type ChatFileInfo = typeof ChatFileInfo.Type;

// A chat with no renderer cwd can still contain absolute links. The server
// can classify the saved destination without probing anything beyond the
// workspace. Only an in-workspace file has metadata or a readable revision.
export const ChatFileInspection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("outside-workspace") }),
  ChatFileInfo,
]);
export type ChatFileInspection = typeof ChatFileInspection.Type;

// Desktop-only reply to an explicit, one-time native approval. No handle,
// persistent grant, server revision or reusable file URL leaves the desktop.
export const LocalChatFilePreview = Schema.Union([
  Schema.Literals(["cancelled", "failed", "large"]),
  Schema.Uint8Array.check(Schema.isMaxLength(CHAT_FILE_MAX_BYTES)),
]);
export type LocalChatFilePreview = typeof LocalChatFilePreview.Type;
