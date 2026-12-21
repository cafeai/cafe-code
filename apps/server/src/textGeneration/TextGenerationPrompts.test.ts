import { describe, expect, it } from "vitest";

import { TextGenerationError } from "@cafecode/contracts";
import { buildThreadMetadataPrompt } from "./TextGenerationPrompts.ts";
import { normalizeCliError, sanitizeThreadTitle } from "./TextGenerationUtils.ts";

describe("buildThreadMetadataPrompt", () => {
  it("shares one bounded message and attachment section while preserving both naming rules", () => {
    const result = buildThreadMetadataPrompt({
      message: "unique request text " + "x".repeat(20_000),
      attachments: [
        {
          type: "image",
          id: "combined-image",
          name: "unique-screenshot.png",
          mimeType: "image/png",
          sizeBytes: 120,
        },
      ],
    });
    expect(result.prompt.match(/unique request text/g)).toHaveLength(1);
    expect(result.prompt.match(/unique-screenshot.png/g)).toHaveLength(1);
    expect(result.prompt).toContain("keys: title, branch");
    expect(result.prompt).toContain("3-8 words");
    expect(result.prompt).toContain("2-6 words");
    expect(result.prompt.length).toBeLessThan(10_000);
  });
});

describe("sanitizeThreadTitle", () => {
  it("truncates long titles with the shared sidebar-safe limit", () => {
    expect(
      sanitizeThreadTitle(
        '  "Reconnect failures after restart because the session state does not recover"  ',
      ),
    ).toBe("Reconnect failures after restart because the se...");
  });
});

describe("normalizeCliError", () => {
  it("detects 'Command not found' and includes CLI name in the message", () => {
    const error = normalizeCliError(
      "claude",
      "generateCommitMessage",
      new Error("Command not found: claude"),
      "Something went wrong",
    );

    expect(error).toBeInstanceOf(TextGenerationError);
    expect(error.detail).toContain("Claude CLI");
    expect(error.detail).toContain("not available on PATH");
  });

  it("returns the error as-is if it is already a TextGenerationError", () => {
    const existing = new TextGenerationError({
      operation: "generatePrContent",
      detail: "Already wrapped",
    });

    const result = normalizeCliError("claude", "generatePrContent", existing, "fallback");

    expect(result).toBe(existing);
  });

  it("wraps unknown non-Error values with the fallback message", () => {
    const result = normalizeCliError("codex", "generateCommitMessage", "string error", "fallback");

    expect(result).toBeInstanceOf(TextGenerationError);
    expect(result.detail).toBe("fallback");
  });
});
