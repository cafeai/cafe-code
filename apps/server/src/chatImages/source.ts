import { readFully, withWorkspaceFile } from "@cafecode/shared/workspaceFile";
import { normalizeUri } from "micromark-util-sanitize-uri";
import { fromMarkdown } from "mdast-util-from-markdown";
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_PER_MESSAGE } from "@cafecode/contracts";
import { parseImageHeader } from "@cafecode/shared/rasterImageHeader";

function resolveMarkdownImageDestination(raw: string): { source: string; path: string } | null {
  if (/^file:/iu.test(raw)) {
    try {
      const parsed = new URL(raw);
      // Only unwrap local empty-authority file:/// URIs; reject remote hosts,
      // credentials, queries, and fragments so the frontend rewrite and server
      // workspace boundary agree on the exact local image path.
      if (
        parsed.protocol !== "file:" ||
        parsed.hostname !== "" ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.search !== "" ||
        parsed.hash !== "" ||
        parsed.pathname.length === 0
      ) {
        return null;
      }
      const normalizedSource = parsed.pathname.replace(/^\/([A-Za-z]:\/)/u, "$1");
      const decodedPath = decodeURIComponent(normalizedSource);
      if (decodedPath.length === 0 || /[\p{Cc}]/u.test(decodedPath)) return null;
      return { source: normalizeUri(normalizedSource), path: decodedPath };
    } catch {
      return null;
    }
  }
  return { source: normalizeUri(raw), path: raw };
}

export function markdownImageSources(text: string): Array<{ source: string; path: string }> {
  // Parse a bounded saved snapshot, never individual token deltas. A regex
  // cannot distinguish examples in code from actual Markdown image nodes.
  if (text.length > 512 * 1024 || !text.includes("![")) return [];
  const tree = fromMarkdown(text);
  const definitions = new Map<string, string>();
  const images: Array<{ url?: string; identifier?: string }> = [];
  const visit = (node: typeof tree | (typeof tree.children)[number]) => {
    if (node.type === "definition") definitions.set(node.identifier, node.url);
    if (node.type === "image") images.push({ url: node.url });
    if (node.type === "imageReference") images.push({ identifier: node.identifier });
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(tree);
  const seen = new Set<string>();
  const resolved: Array<{ source: string; path: string }> = [];
  for (const image of images) {
    const raw = image.url ?? definitions.get(image.identifier ?? "");
    if (!raw) continue;
    const entry = resolveMarkdownImageDestination(raw);
    if (!entry || seen.has(entry.source)) continue;
    seen.add(entry.source);
    resolved.push(entry);
    if (resolved.length >= CHAT_IMAGE_MAX_PER_MESSAGE) break;
  }
  return resolved;
}

/** Read only regular raster files below explicit workspace roots. */
export const readWorkspaceImage = (source: string, roots: readonly string[]) =>
  withWorkspaceFile(source, roots, CHAT_IMAGE_MAX_BYTES, async (handle, size) => {
    // One extra byte detects a file that grew after its size was admitted.
    const bytes = Buffer.alloc(size + 1);
    const length = await readFully(handle, bytes, 0);
    if (length !== size) throw new Error("image unavailable");
    const data = bytes.subarray(0, length);
    const metadata = parseImageHeader(data);
    if (
      !metadata ||
      metadata.width > 16_384 ||
      metadata.height > 16_384 ||
      metadata.width * metadata.height > 40_000_000
    )
      throw new Error("image unavailable");
    return { bytes: data, ...metadata, sizeBytes: length };
  });
