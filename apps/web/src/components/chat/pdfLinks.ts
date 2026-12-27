import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { RefProxy } from "pdfjs-dist/types/src/display/api";
import { PDF_CSS_SCALE, pageSize } from "./pdfLayout";

// Only a small, inert subset of PDF.js annotation data ever reaches React.
// PDF.js returns untyped records. Never pass a dictionary to an action
// dispatcher, embed PDF-supplied HTML or infer links from ordinary text.
type Viewport = Pick<
  ReturnType<PDFPageProxy["getViewport"]>,
  "width" | "height" | "convertToViewportPoint"
>;
type SourcePage = { pageNumber: number; numPages: number };
type Destination = {
  page: number | RefProxy;
  x?: number;
  y?: number;
  opposite?: { x: number; y: number };
};
export type PdfLinkTarget =
  | { kind: "web"; url: string }
  | { kind: "internal"; destination: string | Destination };
export type PdfLink = {
  region: number;
  target: PdfLinkTarget;
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
};

// Cap worker results processed, DOM hit regions and individual strings
// independently, including multi-line links with thousands of quadrilaterals.
const MAX_ANNOTATIONS = 2048;
const MAX_REGIONS = 256;
const MAX_URL = 8192;
const NON_DISPLAY_FLAGS = 0x01 | 0x02 | 0x20; // Invisible, Hidden, NoView

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function index(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value) && value >= 0;
}

// Explicit destinations use zero-based page numbers or indirect page
// references. Keep only the point to reveal. A document's requested zoom
// must not replace the reader's fit mode or a temporary custom zoom.
function explicitDestination(raw: unknown): Destination | null {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 6) return null;
  const [reference, mode, x, y, right, top]: unknown[] = raw;
  if (!record(mode) || !raw.slice(2).every((n: unknown) => n === null || finite(n))) return null;
  let page: Destination["page"];
  if (index(reference)) page = reference;
  else if (record(reference) && index(reference.num) && reference.num > 0 && index(reference.gen))
    page = { num: reference.num, gen: reference.gen };
  else return null;

  switch (mode.name) {
    case "XYZ":
      return raw.length === 4 || raw.length === 5
        ? { page, ...(finite(x) ? { x } : {}), ...(finite(y) ? { y } : {}) }
        : null;
    case "Fit":
    case "FitB":
      return raw.length === 2 ? { page } : null;
    case "FitH":
    case "FitBH":
      return raw.length <= 3 ? { page, ...(finite(x) ? { y: x } : {}) } : null;
    case "FitV":
    case "FitBV":
      return raw.length <= 3 ? { page, ...(finite(x) ? { x } : {}) } : null;
    case "FitR":
      return finite(x) && finite(y) && finite(right) && finite(top) && right > x && top > y
        ? { page, x, y: top, opposite: { x: right, y } }
        : null;
    default:
      return null;
  }
}

function linkTarget(data: Record<string, unknown>, source: SourcePage): PdfLinkTarget | null {
  // The bundled worker can also recover a URL from a script and mark
  // newWindow (even false). Never treat that as a user-authored URI link.
  if (
    data.newWindow !== undefined ||
    data.actions ||
    data.attachment ||
    data.resetForm ||
    data.setOCGState
  )
    return null;
  if (data.action !== undefined) {
    // Some PDFs use Named actions for page links. Reduce only the four
    // local page movements to ordinary zero-based destinations, relative
    // to the clicked sheet even when two pages are visible together.
    if (data.dest !== undefined || data.url !== undefined || data.unsafeUrl !== undefined)
      return null;
    let page: number;
    switch (data.action) {
      case "FirstPage":
        page = 0;
        break;
      case "LastPage":
        page = source.numPages - 1;
        break;
      case "PrevPage":
        page = source.pageNumber - 2;
        break;
      case "NextPage":
        page = source.pageNumber;
        break;
      default:
        return null;
    }
    return page >= 0 && page < source.numPages ? { kind: "internal", destination: { page } } : null;
  }
  if (data.dest !== undefined) {
    if (data.url !== undefined || data.unsafeUrl !== undefined) return null;
    const destination =
      typeof data.dest === "string"
        ? data.dest.length <= 2048
          ? data.dest
          : null
        : explicitDestination(data.dest);
    return destination ? { kind: "internal", destination } : null;
  }

  // Only use the worker's resolved URL. In particular, never resolve
  // unsafeUrl or a relative reference against Cafe's authenticated origin.
  const url = data.url;
  if (
    typeof url !== "string" ||
    url.length > MAX_URL ||
    !/^https?:\/\//iu.test(url) ||
    /[\p{Cc}\p{Cf}\s\\]/u.test(url)
  )
    return null;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.href.length > MAX_URL) return null;
    return { kind: "web", url: parsed.href };
  } catch {
    return null;
  }
}

const unit = (n: number) => Math.min(1, Math.max(0, n));

// Resolve the page transform once at unit zoom. Relative coordinates then
// follow the existing sheet through pinch, resize, cropping and rotation.
export function pdfLinks(
  annotations: readonly unknown[],
  viewport: Viewport,
  source: SourcePage,
): PdfLink[] {
  const regions: PdfLink[] = [];
  let inspected = 0;
  for (const data of annotations.slice(0, MAX_ANNOTATIONS)) {
    if (regions.length >= MAX_REGIONS || inspected >= MAX_ANNOTATIONS) break;
    if (
      !record(data) ||
      data.subtype !== "Link" ||
      data.noHTML ||
      !index(data.annotationFlags) ||
      data.annotationFlags & NON_DISPLAY_FLAGS
    )
      continue;
    const target = linkTarget(data, source);
    if (!target) continue;
    const text =
      typeof data.overlaidText === "string"
        ? data.overlaidText
            .slice(0, 160)
            .replace(/[\p{Cc}\p{Cf}]/gu, "")
            .trim()
        : "";
    const add = (x1: unknown, y1: unknown, x2: unknown, y2: unknown) => {
      inspected++;
      if (!finite(x1) || !finite(x2) || !finite(y1) || !finite(y2)) return;
      const [a, b] = viewport.convertToViewportPoint(x1, y1);
      const [c, d] = viewport.convertToViewportPoint(x2, y2);
      if (![a, b, c, d].every(Number.isFinite)) return;
      const left = unit(Math.min(a, c) / viewport.width);
      const top = unit(Math.min(b, d) / viewport.height);
      const width = unit(Math.max(a, c) / viewport.width) - left;
      const height = unit(Math.max(b, d) / viewport.height) - top;
      // Use the immutable source region, including each quad of a link.
      // A PDF can repeat the same annotation ID or URL on one page.
      if (width > 0 && height > 0)
        regions.push({ region: inspected, target, text, left, top, width, height });
    };

    // PDF.js normalizes each quad to TL, TR, BL, BR. Avoid an oversized
    // hitbox covering unrelated text between parts of a wrapped citation.
    const quads = data.quadPoints;
    if (quads instanceof Float32Array && quads.length > 0 && quads.length % 8 === 0) {
      const end = Math.min(quads.length, (MAX_ANNOTATIONS - inspected) * 8);
      for (let i = 0; i < end && regions.length < MAX_REGIONS; i += 8)
        add(quads[i], quads[i + 1], quads[i + 6], quads[i + 7]);
    } else if (Array.isArray(data.rect) && data.rect.length === 4) {
      add(data.rect[0], data.rect[1], data.rect[2], data.rect[3]);
    }
  }
  return regions;
}

// Named destinations and page references may take worker round trips.
// Resolve them only for an activated link, one destination in this document.
export async function resolvePdfDestination(
  pdf: PDFDocumentProxy,
  input: string | Destination,
  signal: AbortSignal,
) {
  if (signal.aborted) return null;
  const dest =
    typeof input === "string" ? explicitDestination(await pdf.getDestination(input)) : input;
  if (!dest || signal.aborted) return null;
  const pageIndex = typeof dest.page === "number" ? dest.page : await pdf.getPageIndex(dest.page);
  if (signal.aborted || !index(pageIndex) || pageIndex >= pdf.numPages) return null;
  const number = pageIndex + 1;
  const page = await pdf.getPage(number);
  if (signal.aborted) return null;
  const viewport = page.getViewport({ scale: PDF_CSS_SCALE });
  const size = pageSize(viewport);
  // Null coordinates have no anchor. Use the page's displayed upper-left
  // corner for each missing axis, even when the underlying PDF is rotated.
  const [left, top] = viewport.convertToPdfPoint(0, 0);
  let [x, y] = viewport.convertToViewportPoint(dest.x ?? left, dest.y ?? top);
  if (dest.opposite) {
    // FitR describes a rectangle. The visually upper-left corner depends
    // on the target page's rotation, so transform both corners first.
    const [x2, y2] = viewport.convertToViewportPoint(dest.opposite.x, dest.opposite.y);
    x = Math.min(x, x2);
    y = Math.min(y, y2);
  }
  if (!finite(x) || !finite(y)) return null;
  return { number, size, point: { x: unit(x / size.width), y: unit(y / size.height) } };
}
