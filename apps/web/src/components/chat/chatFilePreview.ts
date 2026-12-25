import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES, type ChatFileInfo } from "@cafecode/contracts";
import { parseImageHeader } from "@cafecode/shared/rasterImageHeader";
import { parseVideoContainer } from "@cafecode/shared/videoContainer";

export type PreviewContent =
  | { kind: "markdown" | "html" | "text"; text: string }
  | { kind: "image" | "video"; media: Blob }
  | { kind: "pdf" }
  | { kind: "download" | "large" | "invalid" };

const extensions =
  /\.(?:txt|log|csv|tsv|js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|css|scss|less|xml|svg|json|jsonl|jsonc|toml|yaml|yml|ini|conf|sql|py|rb|php|go|rs|swift|c|cpp|h|hpp|cs|java|kt|kts|sh|zsh|bash|fish|ps1|lean|diff|patch|tex|rst|lua|r|dart|hs|ex|exs|scala|jl|zig|lock)$/iu;

// Decide before asking for bytes. In particular, clicking an archive must
// never read, expand or execute its contents. SVG is always text.
export function previewKind({ name, sizeBytes }: ChatFileInfo): PreviewContent["kind"] {
  if (sizeBytes > CHAT_FILE_MAX_BYTES) return "large";
  if (/\.pdf$/iu.test(name)) return "pdf";
  if (/\.(mp4|m4v|mov|webm)$/iu.test(name)) return "video";
  if (/\.(png|jpg|jpeg|gif|webp)$/iu.test(name))
    return sizeBytes <= CHAT_IMAGE_MAX_BYTES ? "image" : "large";
  const kind = /\.(md|mdown|markdown|mdx)$/iu.test(name)
    ? "markdown"
    : /\.html?$/iu.test(name)
      ? "html"
      : extensions.test(name) || /^(readme|license|makefile|dockerfile)$/iu.test(name)
        ? "text"
        : "download";
  if (kind === "download") return kind;
  return sizeBytes <= 512 * 1024 ? kind : "large";
}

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
