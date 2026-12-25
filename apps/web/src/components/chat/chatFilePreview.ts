import { parseImageHeader } from "@cafecode/shared/rasterImageHeader";
import { parseVideoContainer } from "@cafecode/shared/videoContainer";

export type PreviewContent =
  | { kind: "markdown" | "html" | "text"; text: string }
  | { kind: "image" | "video"; media: Blob }
  | { kind: "pdf" }
  | { kind: "download" | "large" | "invalid" };

export async function decodePreview(
  kind: PreviewContent["kind"],
  blob: Blob,
): Promise<PreviewContent> {
  if (kind === "pdf")
    return (await blob.slice(0, 5).text()) === "%PDF-" ? { kind } : { kind: "invalid" };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (kind === "image" || kind === "video") {
    const header =
      kind === "image"
        ? parseImageHeader(bytes)
        : await parseVideoContainer(
            async (offset, size) => bytes.subarray(offset, offset + size),
            bytes.length,
          );
    if (!header || header.width * header.height > 40_000_000) return { kind: "invalid" };
    return { kind, media: blob.slice(0, blob.size, header.mimeType) };
  }
  if (kind === "markdown" || kind === "html" || kind === "text") {
    if (bytes.includes(0)) return { kind: "invalid" };
    try {
      return { kind, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      return { kind: "invalid" };
    }
  }
  return { kind };
}
