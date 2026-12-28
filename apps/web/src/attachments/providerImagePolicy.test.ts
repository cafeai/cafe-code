import { ProviderDriverKind } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import { validateComposerAttachmentsForProvider } from "./providerImagePolicy";

const MIB = 1024 * 1024;

describe("providerImagePolicy", () => {
  it.each(["codex", "claudeAgent", "gemini", "muse", "grok", "opencode"])(
    "accepts 100 MiB files and enforces the mixed 250 MiB limit for %s",
    (driver) => {
      const check = (...sizes: number[]) =>
        validateComposerAttachmentsForProvider({
          provider: ProviderDriverKind.make(driver),
          images: [{ name: "plot.png", mimeType: "image/png", sizeBytes: 5 * MIB }],
          files: sizes.map((sizeBytes, i) => ({ name: `part-${i}.tex`, sizeBytes })),
          locale: "en",
        });
      expect(check(100 * MIB, 100 * MIB, 45 * MIB)).toBeNull();
      expect(check(100 * MIB + 1)).toContain("100MB");
      expect(check(100 * MIB, 100 * MIB, 45 * MIB + 1)).toContain("250MB");
      // Exercise both boundaries at once with one image and 31 other files.
      const tinyFiles = Array<number>(28).fill(1);
      expect(check(100 * MIB, 100 * MIB, 45 * MIB - 28, ...tinyFiles)).toBeNull();
      expect(check(100 * MIB, 100 * MIB, 45 * MIB - 27, ...tinyFiles)).toContain("250MB");
      expect(check(...Array<number>(32).fill(1))).toContain("32 files");
      const images = Array.from({ length: 32 }, (_, i) => ({
        name: `image-${i}.png`,
        mimeType: "image/png",
        sizeBytes: 1024,
      }));
      expect(
        validateComposerAttachmentsForProvider({
          provider: ProviderDriverKind.make(driver),
          images,
          files: [],
        }),
      ).toBeNull();
    },
  );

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
    const check = (count: number) =>
      validateComposerAttachmentsForProvider({
        provider: axiom,
        locale: "en",
        images: [{ name: "plot.png", mimeType: "image/png", sizeBytes: 1 }],
        files: Array.from({ length: count }, (_, i) => ({ name: `part-${i}`, sizeBytes: 1 })),
      });
    expect(check(7)).toBeNull();
    expect(check(8)).toContain("8 files");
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
