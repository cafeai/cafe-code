import {
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatFileAttachment,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type FollowUpQueueBlockedCode,
  type OrchestrationQueuedFollowUp,
  type ScopedThreadRef,
  type UploadChatAttachment,
  type UploadOrPersistedChatAttachment,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";

import { FileAttachmentRequestError } from "../attachments/fileAttachmentErrors";
import { describePolicyDenial } from "../rpc/transportError";
import { fileRequest, readBounded, stageImageAttachment } from "../attachments/fileAttachments";
import { needsImageStreaming } from "../attachments/providerImagePolicy";
import type { ComposerImageAttachment } from "../composerDraftStore";
import { readFileAsDataUrl } from "../components/ChatView.logic";
import { getPrimaryKnownEnvironment } from "../environments/primary";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import {
  getEnvironmentHttpBaseUrl,
  listSavedEnvironmentRecords,
  resolveEnvironmentHttpUrl,
} from "../environments/runtime/catalog";

const VALID_IMAGE_MIME_PATTERN = /^image\/[a-z0-9.+-]+$/i;
const MAX_IMAGE_MIME_LENGTH = 100;

export interface BuildServerFollowUpEnqueueAttachmentsOptions {
  readonly environmentId?: EnvironmentId;
  /** Only ordinary, non-encrypted sends can opt into provisional file staging. */
  readonly streamTarget?: ScopedThreadRef | undefined;
  readonly signal?: AbortSignal;
}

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
      persistedEnvironmentId: environmentId,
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
  options?: BuildServerFollowUpEnqueueAttachmentsOptions,
): Promise<UploadChatAttachment[]> {
  if (images.length === 0) {
    return [...files];
  }
  if (options?.signal?.aborted) {
    throw new FileAttachmentRequestError("cancelled");
  }
  const controller = new AbortController();
  const signal = options?.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  try {
    if (needsImageStreaming(images)) {
      const target = options?.streamTarget;
      if (!target || (options.environmentId && target.environmentId !== options.environmentId))
        throw new FileAttachmentRequestError("too-large");
      // Process one at a time. Never allocate a second batch of base64 strings
      // or exhaust the server's shared upload slots on a multi-image drop.
      const staged: UploadChatAttachment[] = [];
      for (const image of images) {
        if (signal.aborted) throw new FileAttachmentRequestError("cancelled");
        const file = image.persistedAttachmentId
          ? await recoverPersistedImageFile(image, { environmentId: target.environmentId, signal })
          : image.file;
        staged.push(
          await stageImageAttachment({
            environmentId: target.environmentId,
            targetThreadId: target.threadId,
            file,
            signal,
          }),
        );
      }
      return [...staged, ...files];
    }
    const imageUploads = await Promise.all(
      images.map(async (image): Promise<Extract<UploadChatAttachment, { type: "image" }>> => {
        const environmentId = options?.environmentId ?? options?.streamTarget?.environmentId;
        const file = image.persistedAttachmentId
          ? await recoverPersistedImageFile(image, {
              ...(environmentId ? { environmentId } : {}),
              signal,
            })
          : image.file;
        return {
          type: "image",
          name: image.name,
          mimeType: file.type || image.mimeType,
          sizeBytes: file.size,
          dataUrl: await readFileAsDataUrl(file),
        };
      }),
    );
    return [...imageUploads, ...files];
  } catch (error) {
    controller.abort();
    throw error;
  }
}

export async function buildServerFollowUpUpdateAttachments(
  images: readonly ComposerImageAttachment[],
  files: readonly ChatFileAttachment[],
  streamTarget?: ScopedThreadRef,
): Promise<UploadOrPersistedChatAttachment[]> {
  // Edits reuse admitted handles in place. Only new images incur upload cost.
  const incoming = await buildServerFollowUpEnqueueAttachments(
    images.filter((image) => !image.persistedAttachmentId),
    [],
    { streamTarget },
  );
  let next = 0;
  const imageAttachments = images.map((image): UploadOrPersistedChatAttachment => {
    if (image.persistedAttachmentId) {
      return {
        type: "image",
        id: image.persistedAttachmentId,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      };
    }
    return incoming[next++]!;
  });
  return [...imageAttachments, ...files];
}

function normalizeImageMimeType(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const normalized = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    normalized.length === 0 ||
    normalized.length > MAX_IMAGE_MIME_LENGTH ||
    !VALID_IMAGE_MIME_PATTERN.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function parseNormalizedOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function resolvePersistedImageEnvironmentId(
  image: ComposerImageAttachment,
  explicitEnvironmentId?: EnvironmentId,
): EnvironmentId {
  if (image.persistedEnvironmentId) {
    if (explicitEnvironmentId && explicitEnvironmentId !== image.persistedEnvironmentId) {
      throw new FileAttachmentRequestError("environment-unavailable");
    }
    return image.persistedEnvironmentId;
  }
  if (explicitEnvironmentId) {
    return explicitEnvironmentId;
  }
  const attachmentId = image.persistedAttachmentId?.trim();
  if (!attachmentId) {
    throw new FileAttachmentRequestError("unavailable");
  }
  const expectedPath = `/attachments/${encodeURIComponent(attachmentId)}`;
  const previewUrl = image.previewUrl.trim();
  const primary = getPrimaryKnownEnvironment();
  if (previewUrl.startsWith("/") && !previewUrl.startsWith("//")) {
    let parsedRelative: URL;
    try {
      parsedRelative = new URL(previewUrl, "http://placeholder.invalid");
    } catch {
      throw new FileAttachmentRequestError("environment-unavailable");
    }
    if (
      parsedRelative.pathname !== expectedPath ||
      parsedRelative.search !== "" ||
      parsedRelative.hash !== "" ||
      !primary?.environmentId
    ) {
      throw new FileAttachmentRequestError("environment-unavailable");
    }
    return primary.environmentId;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(previewUrl);
  } catch {
    throw new FileAttachmentRequestError("environment-unavailable");
  }
  if (
    (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    parsedUrl.pathname !== expectedPath ||
    parsedUrl.search !== "" ||
    parsedUrl.hash !== ""
  ) {
    throw new FileAttachmentRequestError("environment-unavailable");
  }

  if (primary?.environmentId) {
    let primaryResolvedOrigin: string | null = null;
    try {
      primaryResolvedOrigin = parseNormalizedOrigin(resolvePrimaryEnvironmentHttpUrl(expectedPath));
    } catch {
      primaryResolvedOrigin = null;
    }
    const primaryCatalogOrigin = parseNormalizedOrigin(
      getEnvironmentHttpBaseUrl(primary.environmentId),
    );
    if (parsedUrl.origin === primaryResolvedOrigin || parsedUrl.origin === primaryCatalogOrigin) {
      return primary.environmentId;
    }
  }

  const matchedSaved = listSavedEnvironmentRecords().filter(
    (record) => parseNormalizedOrigin(record.httpBaseUrl) === parsedUrl.origin,
  );
  if (matchedSaved.length === 1) {
    return matchedSaved[0]!.environmentId;
  }
  throw new FileAttachmentRequestError("environment-unavailable");
}

async function recoverPersistedImageFile(
  image: ComposerImageAttachment,
  options: {
    readonly environmentId?: EnvironmentId;
    readonly signal: AbortSignal;
  },
): Promise<File> {
  const attachmentId = image.persistedAttachmentId?.trim();
  if (!attachmentId) {
    throw new FileAttachmentRequestError("unavailable");
  }
  const environmentId = resolvePersistedImageEnvironmentId(image, options.environmentId);
  const response = await fileRequest(
    environmentId,
    `/attachments/${encodeURIComponent(attachmentId)}`,
    { signal: options.signal },
  );
  if (response.status === 204 || response.status === 205) {
    await response.body?.cancel().catch(() => undefined);
    throw new FileAttachmentRequestError("unavailable");
  }

  const rawContentType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const resolvedMimeType =
    !rawContentType || rawContentType === "application/octet-stream"
      ? normalizeImageMimeType(image.mimeType)
      : normalizeImageMimeType(rawContentType);
  if (!resolvedMimeType) {
    await response.body?.cancel().catch(() => undefined);
    throw new FileAttachmentRequestError("unavailable");
  }

  const rawContentLength = response.headers.get("content-length")?.trim();
  if (rawContentLength && /^\d+$/u.test(rawContentLength)) {
    const declaredBytes = Number(rawContentLength);
    if (
      !Number.isSafeInteger(declaredBytes) ||
      declaredBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new FileAttachmentRequestError("too-large");
    }
  }

  let bytes: Uint8Array;
  try {
    bytes = await readBounded(response, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === uiText("The attachment response was too large.")
    ) {
      throw new FileAttachmentRequestError("too-large");
    }
    throw new FileAttachmentRequestError(options.signal.aborted ? "cancelled" : "transfer-failed");
  }
  if (bytes.byteLength === 0) {
    throw new FileAttachmentRequestError("unavailable");
  }

  return new File([bytes.slice()], image.name || "attachment", {
    type: resolvedMimeType,
  });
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
    case "policy-denied":
      return (
        describePolicyDenial(blockedReason, locale) ??
        uiText("A server plugin blocked this prompt.", undefined, undefined, locale)
      );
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
    case "policy-denied":
    case "secrets-unavailable":
    case "provider-unavailable":
    case "attachments-unavailable":
    case "delivery-failed":
    case null:
      return "error";
  }
}
