import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES,
  ProviderDriverKind,
} from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import {
  IMAGE_OPTIMIZE_TARGET_BYTES,
  getImageOptimizeTargetBytes,
  getProviderAttachmentPolicy,
  validateComposerAttachmentsForProvider,
} from "./providerImagePolicy";

const MIB = 1024 * 1024;

describe("providerImagePolicy", () => {
  it("exposes Gemini's 10 MiB per-image / 20 MiB per-turn policy without GIF support", () => {
    const policy = getProviderAttachmentPolicy(ProviderDriverKind.make("gemini"));
    expect(policy.maxAttachments).toBe(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(policy.maxImageBytes).toBe(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
    expect(policy.maxTurnImageBytes).toBe(20 * MIB);
    expect(policy.maxFileBytes).toBe(PROVIDER_SEND_TURN_MAX_FILE_BYTES);
    expect(policy.maxTotalAttachmentBytes).toBe(PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES);
    expect(policy.allowedImageMimeTypes.has("image/png")).toBe(true);
    expect(policy.allowedImageMimeTypes.has("image/jpeg")).toBe(true);
    expect(policy.allowedImageMimeTypes.has("image/webp")).toBe(true);
    expect(policy.allowedImageMimeTypes.has("image/gif")).toBe(false);
  });

  it("exposes Axiom's stricter 5 MiB image / 10 MiB file / 16 MiB total policy", () => {
    const policy = getProviderAttachmentPolicy(ProviderDriverKind.make("axiom"));
    expect(policy.maxImageBytes).toBe(5 * MIB);
    expect(policy.maxFileBytes).toBe(10 * MIB);
    expect(policy.maxTotalAttachmentBytes).toBe(16 * MIB);
    expect(policy.allowedImageMimeTypes.has("image/gif")).toBe(true);
  });

  it("uses global defaults for other providers and targets 3.5 MiB for optimization", () => {
    for (const driver of ["claudeAgent", "codex", "grok", "opencode"] as const) {
      const kind = ProviderDriverKind.make(driver);
      const policy = getProviderAttachmentPolicy(kind);
      expect(policy.maxImageBytes).toBe(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);
      expect(policy.maxFileBytes).toBe(PROVIDER_SEND_TURN_MAX_FILE_BYTES);
      expect(policy.maxTotalAttachmentBytes).toBe(PROVIDER_SEND_TURN_MAX_TOTAL_ATTACHMENT_BYTES);
      expect(policy.allowedImageMimeTypes.has("image/gif")).toBe(true);
      expect(getImageOptimizeTargetBytes(kind)).toBe(IMAGE_OPTIMIZE_TARGET_BYTES);
    }
  });

  it("validates Gemini format, per-image, and 20 MiB combined image limits", () => {
    const gemini = ProviderDriverKind.make("gemini");
    expect(
      validateComposerAttachmentsForProvider({
        provider: gemini,
        images: [{ name: "anim.gif", mimeType: "image/gif", sizeBytes: 1024 }],
        files: [],
      }),
    ).toBe(
      "'anim.gif' uses an image format not supported by this provider. Use PNG, JPEG, or WebP.",
    );

    expect(
      validateComposerAttachmentsForProvider({
        provider: gemini,
        images: [{ name: "huge.png", mimeType: "image/png", sizeBytes: 10 * MIB + 1 }],
        files: [],
      }),
    ).toBe("'huge.png' exceeds the 10MB attachment limit.");

    expect(
      validateComposerAttachmentsForProvider({
        provider: gemini,
        images: [
          { name: "a.png", mimeType: "image/png", sizeBytes: 8 * MIB },
          { name: "b.png", mimeType: "image/png", sizeBytes: 8 * MIB },
          { name: "c.png", mimeType: "image/png", sizeBytes: 5 * MIB },
        ],
        files: [],
      }),
    ).toBe("Combined images exceed this provider's 20MB limit.");

    expect(
      validateComposerAttachmentsForProvider({
        provider: gemini,
        images: [{ name: "retina.png", mimeType: "image/png", sizeBytes: 6 * MIB }],
        files: [],
      }),
    ).toBeNull();
  });

  it("validates Axiom per-image, per-file, and 16 MiB total limits", () => {
    const axiom = ProviderDriverKind.make("axiom");
    expect(
      validateComposerAttachmentsForProvider({
        provider: axiom,
        images: [{ name: "shot.png", mimeType: "image/png", sizeBytes: 5 * MIB + 1 }],
        files: [],
      }),
    ).toBe("'shot.png' exceeds the 5MB attachment limit.");

    expect(
      validateComposerAttachmentsForProvider({
        provider: axiom,
        images: [],
        files: [{ name: "archive.bin", sizeBytes: 10 * MIB + 1 }],
      }),
    ).toBe("'archive.bin' exceeds the 10MB attachment limit.");

    expect(
      validateComposerAttachmentsForProvider({
        provider: axiom,
        images: [
          { name: "a.png", mimeType: "image/png", sizeBytes: 4 * MIB },
          { name: "b.png", mimeType: "image/png", sizeBytes: 4 * MIB },
          { name: "c.png", mimeType: "image/png", sizeBytes: 4 * MIB },
        ],
        files: [{ name: "notes.txt", sizeBytes: 5 * MIB }],
      }),
    ).toBe("Combined attachments exceed this provider's 16MB limit.");
  });
});
