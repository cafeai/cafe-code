import { uiText } from "@cafecode/shared/i18n";
import { MAX_PNG_BYTES, MAX_PNG_DIMENSION, MAX_PNG_PIXELS } from "@cafecode/contracts";
import { rasterizeSvgToPng, serializeImageCanvasPng } from "./imageExport";

function getTABLE_EXPORT_FAILURE() {
  return uiText("This table could not be exported as an image.");
}

// Most exported tables are simple label/value grids. Paint their actual
// text runs directly, without an SVG foreignObject, a second font loader or
// a data URL decoder. Never flatten rich cells or silently drop content.
// Anything outside this deliberately small subset uses the audited snapshotter.
function plainTableCanvas(table: HTMLTableElement): HTMLCanvasElement | null {
  const padding = 8;
  const bounds = table.getBoundingClientRect();
  const width = Math.ceil(bounds.width) + 2 * padding;
  const height = Math.ceil(bounds.height) + 2 * padding;
  const tableStyle = getComputedStyle(table);
  const background = tableStyle.getPropertyValue("--background").trim();
  if (
    !table.isConnected ||
    !bounds.width ||
    !bounds.height ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS ||
    table.scrollWidth > Math.ceil(bounds.width) ||
    table.scrollHeight > Math.ceil(bounds.height) ||
    !CSS.supports("color", background) ||
    tableStyle.borderCollapse !== "collapse"
  )
    return null;

  // Bound inspection before allocating pixels. Walk only the table's own
  // text and structural elements. In particular, images, links, SVG, MathML
  // and arbitrary attributes never become canvas inputs.
  const elements: Element[] = [];
  const walker = document.createTreeWalker(table, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let characters = 0;
  let nodes = 0;
  do {
    const node = walker.currentNode;
    if (++nodes > 2048) return null;
    if (node instanceof Text) {
      characters += node.length;
      if (
        characters > 64_000 ||
        (!(node.parentElement instanceof HTMLTableCellElement) && node.data.trim())
      )
        return null;
      continue;
    }
    if (
      !(node instanceof Element) ||
      !(
        node === table ||
        node instanceof HTMLTableSectionElement ||
        node instanceof HTMLTableRowElement ||
        node instanceof HTMLTableCellElement
      )
    )
      return null;
    const element = node;
    for (const pseudo of ["::before", "::after"]) {
      const content = getComputedStyle(element, pseudo).content;
      if (content !== "none" && content !== "normal" && content !== '""') return null;
    }
    elements.push(element);
  } while (walker.nextNode());

  const range = document.createRange();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  // Never retain a large allocation while falling back to the rich renderer.
  let complete = false;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);
    ctx.translate(padding - bounds.left, padding - bounds.top);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const element of elements) {
      const style = getComputedStyle(element);
      if (
        style.visibility !== "visible" ||
        style.opacity !== "1" ||
        style.backgroundImage !== "none" ||
        style.display === "none" ||
        style.transform !== "none"
      )
        return null;
      const rect = element.getBoundingClientRect();
      ctx.fillStyle = style.backgroundColor;
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
      if (!(element instanceof HTMLTableCellElement)) continue;
      if (
        element.childElementCount ||
        style.textTransform !== "none" ||
        style.direction !== "ltr" ||
        style.writingMode !== "horizontal-tb" ||
        style.textDecorationLine !== "none"
      )
        return null;
      ctx.strokeStyle = style.borderTopColor;
      ctx.lineWidth = Number.parseFloat(style.borderTopWidth) || 1;
      if (style.borderTopStyle === "solid") ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
      const text = (element.textContent ?? "").replace(/[\t\n\r ]+/g, " ").trim();
      if (!text) continue;
      // The browser already laid out alignment, padding, scroll and fractional
      // positions. A single Range preserves right-aligned numeric columns. Leave
      // wrapping, bidirectional runs and complex typography to the rich path.
      range.selectNodeContents(element);
      const runs = range.getClientRects();
      const line = runs[0];
      if (
        runs.length !== 1 ||
        !line ||
        !line.width ||
        line.right > rect.right + 1 ||
        line.left < rect.left - 1
      )
        return null;
      ctx.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
      ctx.letterSpacing = style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
      if (Math.abs(ctx.measureText(text).width - line.width) > 2) return null;
      ctx.fillStyle = style.color;
      ctx.fillText(text, line.x, line.y + line.height / 2);
    }
    complete = true;
    return canvas;
  } finally {
    if (!complete) canvas.width = canvas.height = 0;
  }
}

export async function createTablePng(source: HTMLTableElement, signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  // Browser text metrics can change once the bundled typefaces finish loading.
  // Wait before measuring so the PNG uses the same complete font layout the
  // user sees, while keeping a cancelled/retired action responsive.
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const aborted = () => finish(new DOMException(uiText("Image export cancelled."), "AbortError"));
    const timeout = setTimeout(() => finish(new Error(getTABLE_EXPORT_FAILURE())), 15_000);
    signal.addEventListener("abort", aborted, { once: true });
    void document.fonts.ready.then(
      () => finish(),
      () => finish(new Error(getTABLE_EXPORT_FAILURE())),
    );
  });
  signal.throwIfAborted();
  if (!source.isConnected) throw new Error(getTABLE_EXPORT_FAILURE());
  const canvas = plainTableCanvas(source);
  if (canvas) {
    try {
      const png = await serializeImageCanvasPng(canvas, signal);
      signal.throwIfAborted();
      if (png.type !== "image/png" || !png.size || png.size > MAX_PNG_BYTES)
        throw new Error(getTABLE_EXPORT_FAILURE());
      return png;
    } finally {
      canvas.width = canvas.height = 0;
    }
  }
  // The embedded typography payload is needed only for rich or wrapped cells.
  const { buildTableExportSvg } = await import("./tableImageExport");
  signal.throwIfAborted();
  const snapshot = buildTableExportSvg(source);
  signal.throwIfAborted();
  return rasterizeSvgToPng({ ...snapshot, signal });
}
