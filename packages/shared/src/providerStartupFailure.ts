import { uiText, type UiLocale } from "./i18n.ts";

/** Closed, server-authored startup failure categories safe for fixed UI copy. */
export type ProviderStartupFailureCategory =
  | "temp-storage-full"
  | "management-tools-attach"
  | "glide-attach"
  | "glide-activate"
  | "glide-capacity";

export function readProviderStartupFailureCategory(
  value: unknown,
): ProviderStartupFailureCategory | undefined {
  switch (value) {
    case "temp-storage-full":
    case "management-tools-attach":
    case "glide-attach":
    case "glide-activate":
    case "glide-capacity":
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
