import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_MAX_BYTES } from "@cafecode/contracts";

const extensions =
  /\.(?:txt|log|csv|tsv|js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|css|scss|less|xml|svg|json|jsonl|jsonc|toml|yaml|yml|ini|conf|sql|py|rb|php|go|rs|swift|c|cpp|h|hpp|cs|java|kt|kts|sh|zsh|bash|fish|ps1|lean|diff|patch|tex|rst|lua|r|dart|hs|ex|exs|scala|jl|zig|lock)$/iu;

// Both the desktop reader and the drawer decide what can be rendered before
// requesting bytes. In particular, archives are never opened for a preview.
export function previewFormat(name: string) {
  if (/\.pdf$/iu.test(name)) return "pdf";
  if (/\.(mp4|m4v|mov|webm)$/iu.test(name)) return "video";
  if (/\.(png|jpg|jpeg|gif|webp)$/iu.test(name)) return "image";
  if (/\.(md|mdown|markdown|mdx)$/iu.test(name)) return "markdown";
  if (/\.html?$/iu.test(name)) return "html";
  // SVG, scripts and source files are displayed only as inert text.
  if (
    extensions.test(name) ||
    /^(?:readme|license|makefile|dockerfile|\.(?:editorconfig|gitattributes|gitignore|dockerignore|prettierignore|npmignore))$/iu.test(
      name,
    )
  )
    return "text";
  return "download";
}

export function previewKind({ name, sizeBytes }: { name: string; sizeBytes: number }) {
  if (sizeBytes > CHAT_FILE_MAX_BYTES) return "large";
  const format = previewFormat(name);
  switch (format) {
    case "video":
    case "pdf":
    case "download":
      return format;
    case "image":
      return sizeBytes <= CHAT_IMAGE_MAX_BYTES ? format : "large";
    default:
      return sizeBytes <= 512 * 1024 ? format : "large";
  }
}
