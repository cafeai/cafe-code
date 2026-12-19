import { uiText, type UiLocale } from "./i18n.ts";

/** Closed, server-authored startup failure categories safe for fixed UI copy. */
export type ProviderStartupFailureCategory =
  | "temp-storage-full"
  | "management-tools-attach"
  | "codex-context-unverified"
  | "standalone-workspace-timeout"
  | "glide-attach"
  | "glide-activate"
  | "glide-capacity"
  | "image-attachment-too-large"
  | "image-attachments-total-too-large"
  | "image-attachment-unsupported-format"
  | "image-attachments-unsupported"
  | "attachments-exceed-limit";

export function readProviderStartupFailureCategory(
  value: unknown,
): ProviderStartupFailureCategory | undefined {
  switch (value) {
    case "temp-storage-full":
    case "management-tools-attach":
    case "codex-context-unverified":
    case "standalone-workspace-timeout":
    case "glide-attach":
    case "glide-activate":
    case "glide-capacity":
    case "image-attachment-too-large":
    case "image-attachments-total-too-large":
    case "image-attachment-unsupported-format":
    case "image-attachments-unsupported":
    case "attachments-exceed-limit":
      return value;
    default:
      return undefined;
  }
}

/** Use fixed localized text for classified startup failures. */
export function providerStartupFailureDetail(
  category: ProviderStartupFailureCategory,
  locale: UiLocale = "en",
): string {
  switch (category) {
    case "temp-storage-full":
      return uiText(
        "Server temporary storage (/tmp) is full or over quota. Free space and retry.",
        undefined,
        undefined,
        locale,
      );
    case "codex-context-unverified":
      return uiText(
        "Cafe couldn't verify the Codex context window and compaction settings. Retry after the next provider check or review Context window for this chat.",
        undefined,
        undefined,
        locale,
      );
    case "standalone-workspace-timeout":
      return uiText(
        "Preparing the standalone chat directory timed out. No message was sent to the provider.",
        undefined,
        undefined,
        locale,
      );
    case "management-tools-attach":
      return uiText(
        "Cafe management tools could not be attached for this session.",
        undefined,
        undefined,
        locale,
      );
    case "glide-attach":
      return uiText("Glide desktop tools could not be attached.", undefined, undefined, locale);
    case "glide-activate":
      return uiText("Glide desktop tools could not be activated.", undefined, undefined, locale);
    case "glide-capacity":
      return uiText(
        "Glide reached its computer use connection limit.",
        undefined,
        undefined,
        locale,
      );
    case "image-attachment-too-large":
      return uiText(
        "An attached image exceeds this provider's size limit. Remove or shrink it and try again.",
        undefined,
        undefined,
        locale,
      );
    case "image-attachments-total-too-large":
      return uiText(
        "The attached images exceed this provider's combined per-message size limit. Remove some images and try again.",
        undefined,
        undefined,
        locale,
      );
    case "image-attachment-unsupported-format":
      return uiText(
        "This provider does not accept one of the attached image formats. Use PNG, JPEG, or WebP and try again.",
        undefined,
        undefined,
        locale,
      );
    case "image-attachments-unsupported":
      return uiText(
        "This provider session or model does not accept image attachments. Remove the images or switch models and try again.",
        undefined,
        undefined,
        locale,
      );
    case "attachments-exceed-limit":
      return uiText(
        "These attachments exceed this provider's attachment count or size limit. Remove some attachments and try again.",
        undefined,
        undefined,
        locale,
      );
  }
}

/** Saved activity payloads are data, but tolerate malformed/local callers
 * without consulting inherited fields or invoking a category accessor. The
 * original message/intent ownership checks remain the caller's separate gate. */
export function readProviderStartupFailureCategoryFromPayload(
  payload: unknown,
): ProviderStartupFailureCategory | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  try {
    const field = Object.getOwnPropertyDescriptor(payload, "startupFailureCategory");
    return field !== undefined && "value" in field
      ? readProviderStartupFailureCategory(field.value)
      : undefined;
  } catch {
    return undefined;
  }
}
