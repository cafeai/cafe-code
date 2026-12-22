import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  type ProviderSendTurnInput,
} from "@cafecode/contracts";
import { containsCafeSecrets, hasCafeSecretReference } from "@cafecode/shared/cafeSecrets";
import * as Effect from "effect/Effect";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import { prepareFileAttachmentPrompt } from "../fileAttachmentPrompt.ts";
import { readExactImage } from "../readExactImage.ts";
import { ProviderAdapterValidationError } from "../Errors.ts";

const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);

export const prepareMuseInput = Effect.fn("prepareMuseInput")(function* (
  input: Pick<ProviderSendTurnInput, "threadId" | "input" | "attachments">,
  attachmentsDir: string,
  operation: "sendTurn" | "steerTurn" = "sendTurn",
) {
  const reject = (issue: string) =>
    new ProviderAdapterValidationError({ provider: "muse", operation, issue });
  const attachments = input.attachments ?? [];
  const text = input.input?.trim();
  if (!text && attachments.length === 0)
    return yield* reject("A message or attachment is required.");
  if (text && (containsCafeSecrets(text) || hasCafeSecretReference(text)))
    return yield* reject("Cafe Secrets are unavailable for Muse Code.");
  const images = attachments.filter((a) => a.type === "image");
  if (
    attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
    attachments.some((a) => !Number.isSafeInteger(a.sizeBytes) || a.sizeBytes <= 0) ||
    attachments.reduce((n, a) => n + a.sizeBytes, 0) >
      PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES ||
    images.reduce((n, a) => n + a.sizeBytes, 0) > 20 * 1024 * 1024
  )
    return yield* reject("The attachments exceed Muse Code's limits.");

  const manifest = yield* Effect.tryPromise({
    try: () =>
      prepareFileAttachmentPrompt({ attachmentsDir, threadId: input.threadId, attachments }),
    catch: () => reject("A file attachment could not be prepared."),
  });
  const blocks = yield* Effect.forEach(images, (attachment) =>
    Effect.gen(function* () {
      if (
        !imageTypes.has(attachment.mimeType) ||
        attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES ||
        parseThreadSegmentFromAttachmentId(attachment.id) !==
          toSafeThreadAttachmentSegment(input.threadId)
      )
        return yield* reject(
          "Muse Code accepts this chat's PNG, JPEG and WebP images up to 10 MiB each.",
        );
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      if (!path) return yield* reject("The image is unavailable.");
      const base64Data = yield* Effect.tryPromise({
        try: () => readExactImage(path, attachment.sizeBytes),
        catch: () => reject("The image is unavailable."),
      });
      return { type: "image", mediaType: attachment.mimeType, base64Data };
    }),
  );
  return [
    ...(text ? [{ type: "text", text }] : []),
    ...(manifest ? [{ type: "text", text: manifest }] : []),
    ...blocks,
  ];
});
