import { ProviderDriverKind } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { validateComposerAttachmentsForProvider } from "./providerImagePolicy";

const MIB = 1024 * 1024;

describe("providerImagePolicy", () => {
  it.each(["gemini", "muse"])(
    "validates %s format, per-image, and 20 MiB combined image limits",
    (driver) => {
      const provider = ProviderDriverKind.make(driver);
      expect(
        validateComposerAttachmentsForProvider({
          provider,
          images: [{ name: "anim.gif", mimeType: "image/gif", sizeBytes: 1024 }],
          files: [],
        }),
      ).toEqual(expect.any(String));

      expect(
        validateComposerAttachmentsForProvider({
          provider,
          images: [{ name: "huge.png", mimeType: "image/png", sizeBytes: 10 * MIB + 1 }],
          files: [],
        }),
      ).toEqual(expect.any(String));

      expect(
        validateComposerAttachmentsForProvider({
          provider,
          images: [
            { name: "a.png", mimeType: "image/png", sizeBytes: 8 * MIB },
            { name: "b.png", mimeType: "image/png", sizeBytes: 8 * MIB },
            { name: "c.png", mimeType: "image/png", sizeBytes: 5 * MIB },
          ],
          files: [],
        }),
      ).toEqual(expect.any(String));

      expect(
        validateComposerAttachmentsForProvider({
          provider,
          images: [{ name: "retina.png", mimeType: "image/png", sizeBytes: 6 * MIB }],
          files: [],
        }),
      ).toBeNull();
    },
  );

  it("validates Axiom per-image, per-file, and 16 MiB total limits", () => {
    const axiom = ProviderDriverKind.make("axiom");
    expect(
      validateComposerAttachmentsForProvider({
        provider: axiom,
        images: [{ name: "shot.png", mimeType: "image/png", sizeBytes: 5 * MIB + 1 }],
        files: [],
      }),
    ).toEqual(expect.any(String));

    expect(
      validateComposerAttachmentsForProvider({
        provider: axiom,
        images: [],
        files: [{ name: "archive.bin", sizeBytes: 10 * MIB + 1 }],
      }),
    ).toEqual(expect.any(String));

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
    ).toEqual(expect.any(String));
  });
});
