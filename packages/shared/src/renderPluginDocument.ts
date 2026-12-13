import { MAX_TITLE_BAR_WEBP_CHARS } from "./renderPluginTheme.ts";

// Format 1 has at most 64 × 64 vector marks and 16 meter layers. Bound
// structural work *before* JSON.parse, independently of the input byte cap.
// Only collapse runs of JSON whitespace outside strings. Keeping a separator
// matters: an invalid "1 2" must never turn into the number 12.
export function makePluginDocument() {
  const chunks: string[] = [];
  let quoted = false;
  let escaped = false;
  let space = false;
  let depth = 0;
  let punctuation = 0;
  let gaps = 0;
  let stringLength = 0;
  let retained = 0;

  function append(text: string): boolean {
    // Join within a chunk so small slices don't retain whole runs of padding.
    const parts: string[] = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        // Even a fully Unicode-escaped title strip fits this bound.
        if (++stringLength > 6 * MAX_TITLE_BAR_WEBP_CHARS + 1) return false;
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') {
          quoted = false;
          stringLength = 0;
        }
        continue;
      }
      if (c === " " || c === "\t" || c === "\n" || c === "\r") {
        if (!space) {
          if (++gaps > 98_304) return false;
          parts.push(text.slice(start, i), " ");
        }
        start = i + 1;
        space = true;
        continue;
      }
      space = false;
      if (c === '"') quoted = true;
      else if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") depth--;
      else if (c !== ":" && c !== ",") continue;
      if (++punctuation > 98_304 || depth < 0 || depth > 16) return false;
    }
    parts.push(text.slice(start));
    const chunk = parts.join("");
    chunks.push(chunk);
    retained += chunk.length;
    // 64 symbols at 96 KiB, even with six-character escapes, plus layers.
    return retained <= 40 * 1024 * 1024;
  }

  return {
    append,
    finish: () => (quoted || depth !== 0 || !punctuation ? null : chunks.join("")),
  };
}
