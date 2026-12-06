import { uiText, type UiLocale } from "./i18n.ts";

/** Presentation categories retained for failure activities saved before Glide was retired. */
export type ProviderStartupFailureCategory = "glide-attach" | "glide-activate" | "glide-capacity";

export function readProviderStartupFailureCategory(
  value: unknown,
): ProviderStartupFailureCategory | undefined {
  switch (value) {
    case "glide-attach":
    case "glide-activate":
    case "glide-capacity":
      return value;
    default:
      return undefined;
  }
}

/** Use fixed localized text for historical activities. */
export function providerStartupFailureDetail(
  category: ProviderStartupFailureCategory,
  locale: UiLocale = "en",
): string {
  switch (category) {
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
