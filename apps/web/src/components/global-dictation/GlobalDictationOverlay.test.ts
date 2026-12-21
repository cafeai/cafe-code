import { describe, expect, it } from "vitest";
import {
  GlobalDictationInsertError,
  globalDictationStatusFromEvent,
  formatGlobalDictationStatus,
} from "./GlobalDictationOverlay";
import { uiText } from "@cafecode/shared/i18n";

describe("GlobalDictationInsertError presentation", () => {
  it("retains only finite native guidance while rendering current language and preserving legacy text", () => {
    const status = globalDictationStatusFromEvent({
      guidance: "accessibility_permission_required",
      reason: "legacy received reason",
    });
    expect(status).toEqual({ kind: "guidance", code: "accessibility_permission_required" });
    for (const locale of ["en", "ja", "ko"] as const) {
      expect(formatGlobalDictationStatus(status!, locale)).toBe(
        uiText(
          "To enable Insert, allow Cafe Code Accessibility in macOS System Settings. You can still Copy or Save.",
          undefined,
          undefined,
          locale,
        ),
      );
    }
    const legacy = globalDictationStatusFromEvent({
      reason: "Unchanged received {private} reason.",
    });
    expect(formatGlobalDictationStatus(legacy!, "ja")).toBe("Unchanged received {private} reason.");
    expect(
      globalDictationStatusFromEvent({ guidance: "private path" as "target_unavailable" }),
    ).toBeUndefined();
    const error = new GlobalDictationInsertError("target_changed");
    const diagnostic = error.message;
    expect(error.displayMessage("ja")).toBe(
      uiText(
        "The original text or selection changed. Nothing was inserted.",
        undefined,
        undefined,
        "ja",
      ),
    );
    expect(error.displayMessage("ko")).toBe(
      uiText(
        "The original text or selection changed. Nothing was inserted.",
        undefined,
        undefined,
        "ko",
      ),
    );
    expect(error.message).toBe(diagnostic);
    expect(error.presentationCode).toBe("target_changed");
    expect(error).not.toHaveProperty("retry");
  });
  it("keeps paste uncertainty separate without authorizing an automatic replay", () => {
    const error = new GlobalDictationInsertError("insertion_uncertain", "paste");
    expect(error.message).toBe(
      "Your draft may have been pasted. Check the field before trying again; Cafe will not repeat the paste automatically. The draft may remain on the clipboard.",
    );
    expect(error.name).toBe("GlobalDictationInsertError");
    expect(error).not.toHaveProperty("retry");
    expect(error).not.toHaveProperty("insertAvailable");
  });

  it("never stores or interpolates unrecognized private native reason data", () => {
    for (const reason of [
      "private target {value} /secret/path <img>",
      {
        toString() {
          throw new Error("Private target must not be coerced");
        },
      },
    ]) {
      const error = new GlobalDictationInsertError(reason);
      expect(error.message).toBe("Could not insert. Your draft is unchanged.");
      expect(error).not.toHaveProperty("reason");
      expect(error).not.toHaveProperty("cause");
    }
  });
});
