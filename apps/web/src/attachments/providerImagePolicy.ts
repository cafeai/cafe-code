import {
  ASTREA_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  type ProviderDriverKind,
} from "@cafecode/contracts";
import { uiText, type UiLocale } from "@cafecode/shared/i18n";

const ONE_MIB = 1024 * 1024;

// Leave room for base64 expansion, the prompt and RPC metadata within both
// direct and relay framing. This selects a transport, not an attachment cap.
export function needsImageStreaming(images: readonly { readonly sizeBytes: number }[]): boolean {
  return images.reduce((total, image) => total + image.sizeBytes, 0) > 64 * ONE_MIB;
}

/**
 * Leave headroom for providers that count base64 bytes and for browser draft
 * storage, while keeping crisp Retina detail. Each provider can still enforce
 * tighter limits on the final request, including its conversation history.
 */
export const IMAGE_OPTIMIZE_TARGET_BYTES = Math.floor(3.5 * ONE_MIB);

/** Maximum raw image size we attempt to decode in-browser to avoid OOM. */
export const MAX_OPTIMIZABLE_SOURCE_IMAGE_BYTES = 32 * ONE_MIB;

const DEFAULT_ALLOWED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const GEMINI_AND_MUSE_ALLOWED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export interface ProviderAttachmentPolicy {
  readonly maxAttachments: number;
  readonly maxImageBytes: number;
  readonly maxTurnImageBytes: number;
  readonly maxFileBytes: number;
  readonly maxTotalAttachmentBytes: number;
  readonly allowedImageMimeTypes: ReadonlySet<string>;
}

const GEMINI_AND_MUSE_ATTACHMENT_POLICY: ProviderAttachmentPolicy = {
  maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  maxTurnImageBytes: 20 * ONE_MIB,
  maxFileBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  maxTotalAttachmentBytes: PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  allowedImageMimeTypes: GEMINI_AND_MUSE_ALLOWED_IMAGE_MIME_TYPES,
};

const AXIOM_ATTACHMENT_POLICY: ProviderAttachmentPolicy = {
  maxAttachments: ASTREA_SEND_TURN_MAX_ATTACHMENTS,
  maxImageBytes: 5 * ONE_MIB,
  maxTurnImageBytes: 16 * ONE_MIB,
  maxFileBytes: 10 * ONE_MIB,
  maxTotalAttachmentBytes: 16 * ONE_MIB,
  allowedImageMimeTypes: DEFAULT_ALLOWED_IMAGE_MIME_TYPES,
};

const DEFAULT_ATTACHMENT_POLICY: ProviderAttachmentPolicy = {
  maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  maxImageBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  maxTurnImageBytes: PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  maxFileBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  maxTotalAttachmentBytes: PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  allowedImageMimeTypes: DEFAULT_ALLOWED_IMAGE_MIME_TYPES,
};

export function getProviderAttachmentPolicy(
  provider: ProviderDriverKind,
): ProviderAttachmentPolicy {
  switch (provider) {
    case "gemini":
    case "muse":
      return GEMINI_AND_MUSE_ATTACHMENT_POLICY;
    case "axiom":
      return AXIOM_ATTACHMENT_POLICY;
    default:
      return DEFAULT_ATTACHMENT_POLICY;
  }
}

export function getImageOptimizeTargetBytes(provider: ProviderDriverKind): number {
  return Math.min(getProviderAttachmentPolicy(provider).maxImageBytes, IMAGE_OPTIMIZE_TARGET_BYTES);
}

export function formatAttachmentSizeLimitLabel(bytes: number, locale?: UiLocale): string {
  return uiText("{value0}MB", { value0: Math.round(bytes / ONE_MIB) }, undefined, locale);
}

/** The drop target and send-time revalidation must describe the same budget. */
export function combinedAttachmentLimitMessage(
  policy: ProviderAttachmentPolicy,
  locale?: UiLocale,
) {
  const limit = formatAttachmentSizeLimitLabel(policy.maxTotalAttachmentBytes, locale);
  return policy.maxTotalAttachmentBytes === PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES
    ? uiText("Combined attachments exceed the {limit} limit.", { limit }, undefined, locale)
    : uiText(
        "Combined attachments exceed this provider's {limit} limit.",
        { limit },
        undefined,
        locale,
      );
}

export function validateComposerAttachmentsForProvider(input: {
  readonly provider: ProviderDriverKind;
  readonly images: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }>;
  readonly files: ReadonlyArray<{
    readonly name: string;
    readonly sizeBytes: number;
  }>;
  readonly locale?: UiLocale;
}): string | null {
  const policy = getProviderAttachmentPolicy(input.provider);
  const { images, files, locale } = input;

  if (images.length + files.length > policy.maxAttachments) {
    return uiText(
      "You can attach up to {limit} files or images per message.",
      { limit: policy.maxAttachments },
      undefined,
      locale,
    );
  }

  for (const image of images) {
    if (!policy.allowedImageMimeTypes.has(image.mimeType.toLowerCase())) {
      return uiText(
        "''{name}'' uses an image format not supported by this provider. Use PNG, JPEG, or WebP.",
        { name: image.name },
        undefined,
        locale,
      );
    }
  }

  for (const image of images) {
    if (image.sizeBytes > policy.maxImageBytes) {
      return uiText(
        "''{name}'' exceeds the {limit} attachment limit.",
        {
          name: image.name,
          limit: formatAttachmentSizeLimitLabel(policy.maxImageBytes, locale),
        },
        undefined,
        locale,
      );
    }
  }

  for (const file of files) {
    if (file.sizeBytes > policy.maxFileBytes) {
      return uiText(
        "''{name}'' exceeds the {limit} attachment limit.",
        {
          name: file.name,
          limit: formatAttachmentSizeLimitLabel(policy.maxFileBytes, locale),
        },
        undefined,
        locale,
      );
    }
  }

  const totalImageBytes = images.reduce((sum, image) => sum + image.sizeBytes, 0);
  if (
    policy.maxTurnImageBytes < policy.maxTotalAttachmentBytes &&
    totalImageBytes > policy.maxTurnImageBytes
  ) {
    return uiText(
      "Combined images exceed this provider's {limit} limit.",
      { limit: formatAttachmentSizeLimitLabel(policy.maxTurnImageBytes, locale) },
      undefined,
      locale,
    );
  }

  const totalFileBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (totalImageBytes + totalFileBytes > policy.maxTotalAttachmentBytes) {
    return combinedAttachmentLimitMessage(policy, locale);
  }

  return null;
}
