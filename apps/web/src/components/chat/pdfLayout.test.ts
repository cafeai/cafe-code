import { describe, expect, it } from "vitest";
import {
  destinationOffset,
  pdfLayout,
  visiblePages,
  reposition,
  stepZoom,
  pageOffset,
  pageSize,
  rasterScale,
  PDF_CSS_SCALE,
} from "./pdfLayout";

const paper = { width: 612 * PDF_CSS_SCALE, height: 792 * PDF_CSS_SCALE };
const view = { width: 536, height: 680 };
const landscape = { width: paper.height, height: paper.width };

describe("PDF sizing and navigation", () => {
  it("fits the width, fits the whole page or keeps the native size independently of density", () => {
    const pages = new Map([[2, landscape]]);
    const width = pdfLayout(4, paper, pages, view, "fit-width");
    const window = pdfLayout(4, paper, pages, view, "fit-window");
    const actual = pdfLayout(4, paper, pages, view, "actual-size");
    expect(width.page(1).width).toBeCloseTo(width.page(2).width);
    expect(width.width).toBeCloseTo(view.width);
    expect(actual.page(1)).toMatchObject({ width: 816, height: 1056, zoom: 1 });
    expect(actual.page(2)).toMatchObject({ width: 1056, height: 816, zoom: 1 });
    for (const page of [1, 2, 3]) {
      const box = window.page(page);
      expect(box.top + box.height - box.start).toBeLessThanOrEqual(view.height);
      expect(box.width).toBeLessThanOrEqual(view.width);
      expect(visiblePages(window, box.start).current).toBe(page);
    }
    expect(rasterScale(paper, 2)).toBe(2);
    expect(stepZoom(1, 1)).toBeGreaterThan(1);
    expect(stepZoom(4, 1)).toBe(4);
    expect(stepZoom(0.1, -1)).toBe(0.1);
  });

  it("centers short pages and clamps jumps cleanly near either end", () => {
    const small = pdfLayout(12, paper, new Map([[6, landscape]]), view, 0.1);
    expect(visiblePages(small, pageOffset(small, 6)).current).toBe(6);
    expect(pageOffset(small, 1)).toBe(0);
    expect(pageOffset(small, 12)).toBeCloseTo(small.scrollHeight - view.height);
    const singleScreen = pdfLayout(2, paper, new Map(), view, 0.1);
    expect(pageOffset(singleScreen, 2)).toBe(0);
  });

  it("reveals a linked passage within the target sheet even with a compressed scrollbar", () => {
    for (const mode of ["fit-window", "fit-width", "actual-size", 4] as const) {
      const layout = pdfLayout(100_000, paper, new Map([[45_000, landscape]]), view, mode);
      const box = layout.page(45_000);
      const point = { x: 0.9, y: 0.95 };
      const offset = destinationOffset(layout, box.number, point);
      const x = box.left + box.width * point.x - offset.left;
      const y = box.top + box.height * point.y - offset.top * layout.ratio;
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(view.width);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThan(view.height);
      expect(visiblePages(layout, offset.top).current).toBe(box.number);
    }
  });

  it("keeps a passage under the pointer through zoom and page size corrections", () => {
    const before = pdfLayout(60, paper, new Map(), view, "actual-size");
    const after = pdfLayout(60, paper, new Map([[4, landscape]]), view, 2);
    const pointer = { x: 180, y: 100 };
    const left = 110;
    const top = before.page(25).top + 150;
    const result = reposition(before, after, top, left, pointer);
    const from = before.page(25),
      to = after.page(25);
    expect((result.left + pointer.x - to.left) / to.width).toBeCloseTo(
      (left + pointer.x - from.left) / from.width,
    );
    expect((result.top + pointer.y - to.top) / to.height).toBeCloseTo(
      (top + pointer.y - from.top) / from.height,
    );
    expect(visiblePages(after, result.top).current).toBe(25);
  });

  it("keeps rendering bounded at both zoom extremes and reaches the last page of long documents", () => {
    for (const mode of [0.1, 4]) {
      const layout = pdfLayout(100_000, paper, new Map(), view, mode);
      const range = visiblePages(layout, layout.page(70_000).start / layout.ratio);
      expect(range.start).toBeLessThanOrEqual(70_000);
      expect(range.end).toBeGreaterThanOrEqual(70_000);
      expect(range.end - range.start + 1).toBeLessThanOrEqual(14);
      expect(visiblePages(layout, layout.scrollHeight - view.height).current).toBe(100_000);
      const page = layout.page(1);
      const density = rasterScale(page, 4);
      expect(density ** 2 * page.width * page.height).toBeLessThanOrEqual(6_000_001);
    }
    for (const width of [0, -1, NaN, Infinity])
      expect(() => pageSize({ width, height: 30 })).toThrow();
  });
});
