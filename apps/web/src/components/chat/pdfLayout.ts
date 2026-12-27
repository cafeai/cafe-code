import type { PdfSizingMode } from "@cafecode/contracts";

// PDF points are 1/72 inch. Actual size follows the usual 96 CSS pixels per
// inch. Screen pixel density only affects the backing bitmap, never the zoom.
export const PDF_CSS_SCALE = 96 / 72;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
const ZOOM_STOPS = [
  MIN_ZOOM,
  0.15,
  0.2,
  0.25,
  0.33,
  0.4,
  0.5,
  0.67,
  0.75,
  0.85,
  1,
  1.1,
  1.25,
  1.5,
  1.75,
  2,
  2.5,
  3,
  MAX_ZOOM,
];
const GAP = 14;
export type PdfSize = { width: number; height: number };
export type PdfPoint = { x: number; y: number };
export type PdfZoom = PdfSizingMode | number;

export function stepZoom(zoom: number, direction: 1 | -1) {
  // A rounded percentage in the toolbar should change on the next click.
  const current = Math.round(zoom * 100) / 100;
  return direction > 0
    ? (ZOOM_STOPS.find((n) => n > current) ?? MAX_ZOOM)
    : (ZOOM_STOPS.findLast((n) => n < current) ?? MIN_ZOOM);
}

export function pageSize({ width, height }: PdfSize): PdfSize {
  if (![width, height].every((n) => Number.isFinite(n) && n > 0))
    throw new Error("Invalid PDF size");
  return { width, height };
}

function measure(size: PdfSize, view: PdfSize, mode: PdfZoom) {
  const available = Math.max(1, view.height - 2 * GAP);
  const fitWidth = Math.max(1, view.width - 2 * GAP) / size.width;
  const requested =
    typeof mode === "number"
      ? mode
      : mode === "fit-width"
        ? fitWidth
        : mode === "fit-window"
          ? Math.min(fitWidth, available / size.height)
          : 1;
  // Bound hostile page dimensions independently of bitmap allocation. Give
  // tiny pages a minimum slot so even at 10% only a few can be resident.
  const zoom = Math.min(requested, 32768 / Math.max(size.width, size.height));
  const width = Math.max(1, size.width * zoom);
  const height = Math.max(1, size.height * zoom);
  const slot = mode === "fit-window" ? available : Math.max(height, view.height / 10);
  return { width, height, zoom, inset: (slot - height) / 2, stride: slot + GAP };
}

// Most papers have a single page size. Estimate unseen pages from the first
// and record only exceptions (e.g. a landscape foldout). No fetching the rest
// of the document, or allocating one element per page, to make the scrollbar.
export function pdfLayout(
  count: number,
  first: PdfSize,
  exceptions: ReadonlyMap<number, PdfSize>,
  view: PdfSize,
  mode: PdfZoom,
) {
  const base = measure(first, view, mode);
  let width = Math.max(base.width + GAP * 2, view.width);
  let correction = 0;
  const rows = [...exceptions]
    .toSorted(([a], [b]) => a - b)
    .map(([number, size]) => {
      const box = measure(size, view, mode);
      width = Math.max(width, box.width + GAP * 2);
      correction += box.stride - base.stride;
      return { number, box, correction };
    });
  const height = count * base.stride + correction + GAP;
  function page(number: number) {
    let low = 0,
      high = rows.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rows[mid]!.number < number) low = mid + 1;
      else high = mid;
    }
    const measured = rows[low];
    const box = measured?.number === number ? measured.box : base;
    const start = (number - 1) * base.stride + (rows[low - 1]?.correction ?? 0);
    return { ...box, number, start, top: start + GAP + box.inset, left: (width - box.width) / 2 };
  }
  function pageAt(y: number) {
    let low = 1,
      high = count;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (page(mid).start + GAP / 2 <= y) low = mid;
      else high = mid - 1;
    }
    return low;
  }
  // Browsers cap the height of an element. Compress only the scrollbar of
  // exceptionally long documents. Page sizes stay in ordinary CSS pixels.
  const scrollHeight = Math.min(height, 16_000_000);
  const ratio = height === scrollHeight ? 1 : (height - view.height) / (scrollHeight - view.height);
  return { width, height, scrollHeight, ratio, view, mode, count, page, pageAt };
}
export type PdfLayout = ReturnType<typeof pdfLayout>;
export type PdfBox = ReturnType<PdfLayout["page"]>;

// A page shorter than the pane should land in the middle, not above the
// page indicator's midpoint. The browser will clamp at the document ends.
export function pageOffset(layout: PdfLayout, number: number) {
  const row = layout.page(number);
  const padding = Math.max(0, (layout.view.height - row.stride - GAP) / 2);
  const limit = Math.max(0, layout.height - layout.view.height);
  return Math.max(0, Math.min(limit, row.start - padding)) / layout.ratio;
}

// A link points to a location in the displayed page, independent of zoom.
// Reveal that location near the top left, stopping at the page's edges so
// a footnote does not scroll most of its own page out of view.
export function destinationOffset(layout: PdfLayout, number: number, point: PdfPoint) {
  const box = layout.page(number);
  const overflowX = box.width + 2 * GAP - layout.view.width;
  const overflowY = box.height + 2 * GAP - layout.view.height;
  return {
    left:
      overflowX <= 0
        ? (layout.width - layout.view.width) / 2
        : box.left - GAP + Math.min(overflowX, point.x * box.width),
    top:
      overflowY <= 0
        ? pageOffset(layout, number)
        : (box.start + Math.min(overflowY, point.y * box.height)) / layout.ratio,
  };
}

export function visiblePages(layout: PdfLayout, scrollTop: number) {
  const y = scrollTop * layout.ratio;
  const start = Math.max(1, layout.pageAt(y) - 1);
  const end = Math.min(layout.count, layout.pageAt(y + layout.view.height) + 1);
  // At either end an unusually short page may not reach the viewport center.
  const current =
    y <= 0
      ? 1
      : y + layout.view.height >= layout.height - 1
        ? layout.count
        : layout.pageAt(y + layout.view.height / 2);
  return { start, end, current, shift: y - scrollTop };
}

// Keep the same point on the same page when a pane resizes, an estimate
// resolves or the user zooms. Trackpad zoom uses the pointer as its anchor.
export function reposition(
  previous: PdfLayout,
  next: PdfLayout,
  top: number,
  left: number,
  pointer?: { x: number; y: number },
) {
  const y = top * previous.ratio;
  const anchorY = pointer?.y ?? previous.view.height / 2;
  const anchorX = pointer?.x ?? previous.view.width / 2;
  const number = pointer ? previous.pageAt(y + anchorY) : visiblePages(previous, top).current;
  const from = previous.page(number);
  const to = next.page(number);
  const v = (y + anchorY - from.top) / from.height;
  const u = (left + anchorX - from.left) / from.width;
  const align = next.mode === "fit-window" && previous.mode !== next.mode;
  const newTop =
    align || (!pointer && Math.abs(y - from.start) < 1)
      ? to.start
      : to.top + to.height * v - (pointer?.y ?? next.view.height / 2);
  const newLeft = to.left + to.width * u - (pointer?.x ?? next.view.width / 2);
  return { top: Math.max(0, newTop / next.ratio), left: Math.max(0, newLeft) };
}

// Respect both an edge limit and a total pixel budget, including on HiDPI
// displays. CSS layout and selectable text stay at the requested zoom.
export function rasterScale({ width, height }: PdfSize, density: number) {
  return Math.min(density, 4096 / width, 4096 / height, Math.sqrt(6_000_000 / (width * height)));
}
