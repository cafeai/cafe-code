import { describe, expect, it } from "vitest";
import {
  isAnimatedWebpBytes,
  isOptimizableComposerImageFile,
  optimizeComposerImageFile,
  replaceImageFileExtension,
} from "./imageOptimization";
import {
  IMAGE_OPTIMIZE_TARGET_BYTES,
  MAX_OPTIMIZABLE_SOURCE_IMAGE_BYTES,
} from "./providerImagePolicy";

describe("imageOptimization", () => {
  it("selects only oversized static PNG/JPEG/WebP files up to the decode ceiling", () => {
    const target = IMAGE_OPTIMIZE_TARGET_BYTES;
    expect(isOptimizableComposerImageFile({ type: "image/png", size: target }, target)).toBe(false);
    expect(isOptimizableComposerImageFile({ type: "image/png", size: target + 1 }, target)).toBe(
      true,
    );
    expect(isOptimizableComposerImageFile({ type: "image/jpeg", size: target + 1 }, target)).toBe(
      true,
    );
    expect(isOptimizableComposerImageFile({ type: "image/webp", size: target + 1 }, target)).toBe(
      true,
    );
    expect(isOptimizableComposerImageFile({ type: "image/gif", size: target + 1 }, target)).toBe(
      false,
    );
    expect(
      isOptimizableComposerImageFile(
        { type: "image/png", size: MAX_OPTIMIZABLE_SOURCE_IMAGE_BYTES + 1 },
        target,
      ),
    ).toBe(false);
  });

  it("detects animated WebP VP8X headers while leaving static WebP headers false", () => {
    const staticWebp = new Uint8Array(21);
    staticWebp.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    staticWebp.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    staticWebp.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
    staticWebp[20] = 0x10; // alpha bit only
    expect(isAnimatedWebpBytes(staticWebp)).toBe(false);

    const animatedWebp = new Uint8Array(staticWebp);
    animatedWebp[20] = 0x02; // animation flag bit
    expect(isAnimatedWebpBytes(animatedWebp)).toBe(true);

    expect(isAnimatedWebpBytes(new Uint8Array(10))).toBe(false);
  });

  it("replaces extensions safely within 255 characters", () => {
    expect(replaceImageFileExtension("Screen Shot.PNG", "image/webp")).toBe("Screen Shot.webp");
    expect(replaceImageFileExtension("photo.jpeg", "image/jpeg")).toBe("photo.jpg");
    expect(replaceImageFileExtension("clipboard", "image/webp")).toBe("clipboard.webp");
    const longName = `${"a".repeat(260)}.png`;
    const renamed = replaceImageFileExtension(longName, "image/webp");
    expect(renamed.length).toBeLessThanOrEqual(255);
    expect(renamed.endsWith(".webp")).toBe(true);
  });

  it("falls back cleanly when browser image decoding is unavailable", async () => {
    const largePng = new File(
      [new Uint8Array(IMAGE_OPTIMIZE_TARGET_BYTES + 1024)],
      "screenshot.png",
      { type: "image/png" },
    );
    const result = await optimizeComposerImageFile(largePng, {
      targetMaxBytes: IMAGE_OPTIMIZE_TARGET_BYTES,
      hardMaxBytes: 10 * 1024 * 1024,
      allowedMimeTypes: new Set(["image/png", "image/jpeg", "image/webp"]),
    });
    expect(result.optimized).toBe(false);
    expect(result.file).toBe(largePng);
  });
});
