import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { TextContent, TextItem } from "pdfjs-dist/types/src/display/api";

// Selection and search must see the same ordered runs. Keep marked content
// (including PDF-supplied DOM ids) out of the text layer. A hostile page
// cannot allocate an unbounded number of DOM elements or a giant find index.
const MAX_RUNS = 12_000;
const MAX_CHARACTERS = 512 * 1024;
export const MAX_PDF_MATCHES = 1000;
export const MAX_PDF_QUERY = 160;

export async function readPdfText(page: PDFPageProxy, signal: AbortSignal) {
  signal.throwIfAborted();
  const reader = page.streamTextContent({ includeMarkedContent: false }).getReader();
  // PDF.js checks for an Error before marking its worker stream closed. Without
  // one, the browser closes the reader but late worker chunks still reach it.
  // Use a fixed reason for both aborts and limits. Keep the original failure
  // local and don't wait for a worker that may already be shutting down.
  const cancel = () =>
    void reader.cancel(new Error("PDF text read cancelled")).catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  const items: TextItem[] = [];
  const styles: TextContent["styles"] = Object.create(null);
  let length = 0,
    styleCount = 0,
    lang: string | null = null;
  try {
    while (true) {
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      const chunk: TextContent = part.value;
      lang ??= chunk.lang;
      styleCount += Object.keys(chunk.styles).length;
      if (styleCount > MAX_RUNS) throw new Error("PDF font limit");
      Object.assign(styles, chunk.styles);
      for (const item of chunk.items) {
        if (!("str" in item)) continue;
        length += item.str.length;
        if (items.length >= MAX_RUNS || length > MAX_CHARACTERS) throw new Error("PDF text limit");
        items.push(item);
      }
    }
    return { items, styles, lang };
  } catch (error) {
    if (!signal.aborted) cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

type Position = { run: number; offset: number };
export type PdfMatch = { page: number; start: Position; end: Position };

// A word can cross font changes or other PDF drawing operations. Search the
// joined string, then walk forward once to map UTF-16 positions back onto
// the exact DOM text nodes. The pattern contains only escaped literal text.
export function findOnPage(
  page: number,
  items: readonly Pick<TextItem, "str" | "hasEOL">[],
  query: string,
  limit: number,
) {
  const matches: PdfMatch[] = [];
  const term = query.trim().slice(0, MAX_PDF_QUERY);
  if (!term || limit <= 0) return matches;
  const pattern = new RegExp(term.replace(/[.*+?^${}()[\]\\]/gu, "\\$&"), "giu");
  const text = items.map((item) => item.str + (item.hasEOL ? " " : "")).join("");
  let run = 0,
    offset = 0;
  function locate(index: number) {
    while (run < items.length) {
      const item = items[run]!;
      if (index < offset + item.str.length) break;
      offset += item.str.length + (item.hasEOL ? 1 : 0);
      run++;
    }
    return { run, offset: index - offset };
  }
  for (const match of text.matchAll(pattern)) {
    const start = locate(match.index);
    const last = locate(match.index + match[0].length - 1);
    matches.push({ page, start, end: { run: last.run, offset: last.offset + 1 } });
    if (matches.length === limit) break;
  }
  return matches;
}

// Only search on demand, one page at a time. Retain offsets, never a text
// cache. A cancelled search must not change the next query's selected page.
export async function searchPdf(
  pdf: PDFDocumentProxy,
  query: string,
  signal: AbortSignal,
  first: (match: PdfMatch) => void,
) {
  const matches: PdfMatch[] = [];
  let incomplete = false;
  for (let number = 1; number <= pdf.numPages; number++) {
    signal.throwIfAborted();
    try {
      const page = await pdf.getPage(number);
      const { items } = await readPdfText(page, signal);
      signal.throwIfAborted();
      const found = findOnPage(number, items, query, MAX_PDF_MATCHES + 1 - matches.length);
      if (matches.length === 0 && found[0]) first(found[0]);
      matches.push(...found);
      if (matches.length > MAX_PDF_MATCHES) {
        matches.length = MAX_PDF_MATCHES;
        incomplete = true;
        break;
      }
    } catch {
      signal.throwIfAborted();
      // A missing text layer should not take down an otherwise readable PDF.
      incomplete = true;
    }
  }
  return { matches, incomplete };
}
