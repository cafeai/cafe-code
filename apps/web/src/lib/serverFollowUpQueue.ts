import type {
  ChatFileAttachment,
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  FollowUpQueueBlockedCode,
  OrchestrationQueuedFollowUp,
  UploadChatAttachment,
  UploadOrPersistedChatAttachment,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";

import type { ComposerImageAttachment } from "../composerDraftStore";
import { resolveEnvironmentHttpUrl } from "../environments/runtime";
import { readFileAsDataUrl } from "../components/ChatView.logic";

export function supportsServerFollowUpQueue(
  capabilities: ExecutionEnvironmentCapabilities | undefined,
): boolean {
  return capabilities?.serverFollowUpQueue === true;
}

export function persistedFollowUpImagePreviewUrl(
  environmentId: EnvironmentId,
  attachmentId: string,
): string {
  return resolveEnvironmentHttpUrl({
    environmentId,
    pathname: `/attachments/${encodeURIComponent(attachmentId)}`,
  });
}

export function composerImagesFromQueuedFollowUp(
  environmentId: EnvironmentId,
  attachments: OrchestrationQueuedFollowUp["attachments"],
): ComposerImageAttachment[] {
  const result: ComposerImageAttachment[] = [];
  for (const attachment of attachments) {
    if (attachment.type !== "image") continue;
    const previewUrl = persistedFollowUpImagePreviewUrl(environmentId, attachment.id);
    result.push({
      type: "image",
      id: attachment.id,
      persistedAttachmentId: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      previewUrl,
      file: new File([], attachment.name, { type: attachment.mimeType }),
    });
  }
  return result;
}

export function filesFromQueuedFollowUp(
  attachments: OrchestrationQueuedFollowUp["attachments"],
): ChatFileAttachment[] {
  return attachments.filter(
    (attachment): attachment is ChatFileAttachment => attachment.type === "file",
  );
}

export async function buildServerFollowUpEnqueueAttachments(
  images: readonly ComposerImageAttachment[],
  files: readonly ChatFileAttachment[],
): Promise<UploadChatAttachment[]> {
  const imageUploads = await Promise.all(
    images.map(async (image) => ({
      type: "image" as const,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: image.persistedAttachmentId
        ? await fetchPreviewDataUrl(image.previewUrl)
        : await readFileAsDataUrl(image.file),
    })),
  );
  return [...imageUploads, ...files];
}

export async function buildServerFollowUpUpdateAttachments(
  images: readonly ComposerImageAttachment[],
  files: readonly ChatFileAttachment[],
): Promise<UploadOrPersistedChatAttachment[]> {
  const imageAttachments = await Promise.all(
    images.map(async (image): Promise<UploadOrPersistedChatAttachment> => {
      if (image.persistedAttachmentId) {
        return {
          type: "image",
          id: image.persistedAttachmentId,
          name: image.name,
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
        };
      }
      return {
        type: "image",
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        dataUrl: await readFileAsDataUrl(image.file),
      };
    }),
  );
  return [...imageAttachments, ...files];
}

async function fetchPreviewDataUrl(url: string): Promise<string> {
  const response = await fetch(url);
  const blob = await response.blob();
  const file = new File([blob], "attachment", { type: blob.type || "image/png" });
  return readFileAsDataUrl(file);
}

export function formatServerFollowUpBlockedReason(
  blockedCode: FollowUpQueueBlockedCode | null,
  blockedReason: string | null,
  locale: UiLocale,
): string | null {
  if (blockedCode === null && blockedReason === null) {
    return null;
  }
  switch (blockedCode) {
    case "stopped-before-send":
      return uiText("Held after Stop. Send it when you're ready.", undefined, undefined, locale);
    case "review-before-send":
      return uiText("Review this queued follow-up before sending.", undefined, undefined, locale);
    case "secrets-unavailable":
      return uiText(
        "Referenced Cafe Secrets are unavailable for the selected provider.",
        undefined,
        undefined,
        locale,
      );
    case "provider-unavailable":
      return uiText("Selected provider is unavailable or disabled.", undefined, undefined, locale);
    case "attachments-unavailable":
      return uiText(
        "One or more attachments for this queued follow-up are no longer available.",
        undefined,
        undefined,
        locale,
      );
    case "delivery-failed":
      return (
        blockedReason ??
        uiText("Delivery failed. Review and retry sending.", undefined, undefined, locale)
      );
    case null:
      return blockedReason;
  }
}

/** Status-line tone for a server queue block; presentation only. */
export function serverFollowUpBlockedTone(
  blockedCode: FollowUpQueueBlockedCode | null,
): "error" | "attention" | "muted" {
  switch (blockedCode) {
    case "stopped-before-send":
      return "muted";
    case "review-before-send":
      return "attention";
    case "secrets-unavailable":
    case "provider-unavailable":
    case "attachments-unavailable":
    case "delivery-failed":
    case null:
      return "error";
  }
}
