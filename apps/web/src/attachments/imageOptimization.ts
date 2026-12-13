import { MAX_OPTIMIZABLE_SOURCE_IMAGE_BYTES } from "./providerImagePolicy";

const OPTIMIZABLE_STATIC_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const MAX_DECODABLE_SIDE = 16_384;
const MAX_DECODABLE_PIXELS = 64_000_000;
const MAX_FILENAME_LENGTH = 255;

const OPTIMIZATION_LADDER = [
  { maxSide: 4096, quality: 0.9 },
  { maxSide: 3072, quality: 0.82 },
  { maxSide: 2048, quality: 0.8 },
  { maxSide: 1600, quality: 0.75 },
  { maxSide: 1280, quality: 0.72 },
] as const;

export function isOptimizableComposerImageFile(
  file: Pick<File, "type" | "size">,
  targetMaxBytes: number,
): boolean {
  const mimeType = file.type.toLowerCase();
  return (
    OPTIMIZABLE_STATIC_IMAGE_MIME_TYPES.has(mimeType) &&
    file.size > targetMaxBytes &&
    file.size <= MAX_OPTIMIZABLE_SOURCE_IMAGE_BYTES
  );
}

/** Detect animated WebP via standard RIFF/WEBP `VP8X` animation flag (bit 1). */
export function isAnimatedWebpBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 21) return false;
  // "RIFF"
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) {
    return false;
  }
  // "WEBP"
  if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) {
    return false;
  }
  // "VP8X"
  if (bytes[12] !== 0x56 || bytes[13] !== 0x50 || bytes[14] !== 0x38 || bytes[15] !== 0x58) {
    return false;
  }
  return (bytes[20]! & 0x02) !== 0;
}

export function replaceImageFileExtension(name: string, mimeType: string): string {
  const normalizedMime = mimeType.toLowerCase();
  const ext =
    normalizedMime === "image/jpeg"
      ? ".jpg"
      : normalizedMime === "image/webp"
        ? ".webp"
        : normalizedMime === "image/png"
          ? ".png"
          : "";
  const trimmed = name.trim() || "image";
  if (!ext) {
    return trimmed.slice(0, MAX_FILENAME_LENGTH);
  }
  const stem = trimmed.replace(/\.(?:png|jpe?g|webp)$/iu, "") || "image";
  const maxStemLength = Math.max(1, MAX_FILENAME_LENGTH - ext.length);
  return `${stem.slice(0, maxStemLength)}${ext}`;
}

function encodeCanvasBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

function toOptimizedFile(original: File, blob: Blob): File {
  return new File([blob], replaceImageFileExtension(original.name, blob.type), {
    type: blob.type,
    lastModified: original.lastModified,
  });
}

export async function optimizeComposerImageFile(
  file: File,
  options: {
    readonly targetMaxBytes: number;
    readonly hardMaxBytes: number;
    readonly allowedMimeTypes: ReadonlySet<string>;
  },
): Promise<{ readonly file: File; readonly optimized: boolean }> {
  if (!isOptimizableComposerImageFile(file, options.targetMaxBytes)) {
    return { file, optimized: false };
  }
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") {
    return { file, optimized: false };
  }
  if (file.type.toLowerCase() === "image/webp") {
    try {
      const header = new Uint8Array(await file.slice(0, 21).arrayBuffer());
      if (isAnimatedWebpBytes(header)) {
        return { file, optimized: false };
      }
    } catch {
      return { file, optimized: false };
    }
  }

  let bitmap: ImageBitmap | null = null;
  const canvas = document.createElement("canvas");
  try {
    bitmap = await createImageBitmap(file);
    if (
      bitmap.width < 1 ||
      bitmap.height < 1 ||
      bitmap.width > MAX_DECODABLE_SIDE ||
      bitmap.height > MAX_DECODABLE_SIDE ||
      bitmap.width * bitmap.height > MAX_DECODABLE_PIXELS
    ) {
      return { file, optimized: false };
    }
    const context = canvas.getContext("2d");
    if (!context) {
      return { file, optimized: false };
    }

    const longestSide = Math.max(bitmap.width, bitmap.height);
    let bestCandidate: Blob | null = null;

    const recordCandidate = (blob: Blob | null): blob is Blob => {
      if (!blob || blob.size <= 0 || blob.size >= file.size) {
        return false;
      }
      if (!options.allowedMimeTypes.has(blob.type.toLowerCase())) {
        return false;
      }
      if (!bestCandidate || blob.size < bestCandidate.size) {
        bestCandidate = blob;
      }
      return blob.size <= options.targetMaxBytes;
    };

    for (const step of OPTIMIZATION_LADDER) {
      const scale = Math.min(1, step.maxSide / longestSide);
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.width = width;
      canvas.height = height;
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";

      let webpSucceeded = false;
      if (options.allowedMimeTypes.has("image/webp")) {
        context.clearRect(0, 0, width, height);
        context.drawImage(bitmap, 0, 0, width, height);
        const webpBlob = await encodeCanvasBlob(canvas, "image/webp", step.quality);
        if (webpBlob && webpBlob.type.toLowerCase() === "image/webp") {
          webpSucceeded = true;
          if (recordCandidate(webpBlob)) {
            return { file: toOptimizedFile(file, webpBlob), optimized: true };
          }
        }
      }

      if (!webpSucceeded && options.allowedMimeTypes.has("image/jpeg")) {
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, width, height);
        context.drawImage(bitmap, 0, 0, width, height);
        const jpegBlob = await encodeCanvasBlob(canvas, "image/jpeg", step.quality);
        if (recordCandidate(jpegBlob)) {
          return { file: toOptimizedFile(file, jpegBlob), optimized: true };
        }
      }
    }

    if (bestCandidate && (bestCandidate as Blob).size <= options.hardMaxBytes) {
      return { file: toOptimizedFile(file, bestCandidate), optimized: true };
    }
    return { file, optimized: false };
  } catch {
    return { file, optimized: false };
  } finally {
    bitmap?.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
