import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ClientPresenceKind = Schema.Literals(["desktop", "mobile", "web"]);
export type ClientPresenceKind = typeof ClientPresenceKind.Type;

export const ClientReportPresenceInput = Schema.Struct({
  clientKind: ClientPresenceKind,
  focused: Schema.Boolean,
  userActive: Schema.Boolean,
  visibleThreadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(64)),
});
export type ClientReportPresenceInput = typeof ClientReportPresenceInput.Type;

export const NotificationKind = Schema.Literals(["completion", "user-input", "approval"]);
export type NotificationKind = typeof NotificationKind.Type;

export const NotificationDismissReason = Schema.Literals(["read", "resolved", "desktop-active"]);
export type NotificationDismissReason = typeof NotificationDismissReason.Type;

export const ServerNotificationPayload = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: ThreadId,
  kind: NotificationKind,
  tag: TrimmedNonEmptyString,
  title: Schema.String,
  body: Schema.String,
  createdAt: IsoDateTime,
  isCatchUp: Schema.optionalKey(Schema.Boolean),
});
export type ServerNotificationPayload = typeof ServerNotificationPayload.Type;

export const ServerNotificationStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    activeTags: Schema.Array(TrimmedNonEmptyString),
    lastDesktopActiveAtMs: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("notify"),
    notification: ServerNotificationPayload,
  }),
  Schema.Struct({
    type: Schema.Literal("dismiss"),
    tags: Schema.Array(TrimmedNonEmptyString),
    threadId: Schema.optionalKey(ThreadId),
    reason: NotificationDismissReason,
  }),
]);
export type ServerNotificationStreamEvent = typeof ServerNotificationStreamEvent.Type;

export const OrchestrationMarkThreadReadInput = Schema.Struct({
  threadId: ThreadId,
  readAt: IsoDateTime,
});
export type OrchestrationMarkThreadReadInput = typeof OrchestrationMarkThreadReadInput.Type;

export const OrchestrationMarkThreadReadResult = Schema.Struct({
  threadId: ThreadId,
  lastReadAt: IsoDateTime,
});
export type OrchestrationMarkThreadReadResult = typeof OrchestrationMarkThreadReadResult.Type;

export const NativePushPlatform = Schema.Literals(["fcm", "apns"]);
export type NativePushPlatform = typeof NativePushPlatform.Type;

export const NativePushRegisterInput = Schema.Struct({
  platform: NativePushPlatform,
  token: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  notifyOnCompletion: Schema.optionalKey(Schema.Boolean),
  notifyOnUserInput: Schema.optionalKey(Schema.Boolean),
  uiLocale: Schema.optionalKey(Schema.Literals(["en", "ja", "ko"])),
});
export type NativePushRegisterInput = typeof NativePushRegisterInput.Type;

export const NativePushUnregisterInput = Schema.Struct({
  token: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type NativePushUnregisterInput = typeof NativePushUnregisterInput.Type;

export const NativePushStatusResult = Schema.Struct({
  fcmConfigured: Schema.Boolean,
  registeredDeviceCount: NonNegativeInt,
});
export type NativePushStatusResult = typeof NativePushStatusResult.Type;

export class NotificationError extends Schema.TaggedErrorClass<NotificationError>()(
  "NotificationError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
