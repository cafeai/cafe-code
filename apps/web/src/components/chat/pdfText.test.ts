import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { expect, it, vi } from "vitest";
import { findOnPage, readPdfText, searchPdf } from "./pdfText";

it("matches literal text across PDF text runs and returns selectable UTF-16 offsets", () => {
  const items = [
    { str: "🔎 A(", hasEOL: false },
    { str: "B)", hasEOL: true },
    { str: "Test", hasEOL: false },
  ];
  expect(findOnPage(2, items, "a(b) TEST", 10)).toEqual([
    { page: 2, start: { run: 0, offset: 3 }, end: { run: 2, offset: 4 } },
  ]);
  expect(findOnPage(2, items, ".*", 10)).toEqual([]);
  expect(findOnPage(2, items, " ", 10)).toEqual([]);
});

it("bounds repeated results and skips empty PDF runs", () => {
  const items = [
    { str: "", hasEOL: true },
    { str: "abc".repeat(500), hasEOL: false },
  ];
  const results = findOnPage(1, items, "abc", 2);
  expect(results).toHaveLength(2);
  expect(results[1]).toMatchObject({ start: { run: 1, offset: 3 }, end: { run: 1, offset: 6 } });
});

it("drops oversized text layers and releases the page stream", async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue({
        items: [{ str: "x".repeat(512 * 1024 + 1), hasEOL: false }],
        styles: {},
      });
    },
    cancel,
  });
  const page = { streamTextContent: () => stream } as PDFPageProxy;
  await expect(readPdfText(page, new AbortController().signal)).rejects.toThrow("PDF text limit");
  expect(cancel).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledWith(expect.any(Error));
  expect(stream.locked).toBe(false);
});

it("cancels an in-flight search before it can jump or load another page", async () => {
  const controller = new AbortController();
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const cancel = vi.fn();
  const first = vi.fn();
  const getPage = vi.fn(async () => ({
    streamTextContent() {
      opened();
      return new ReadableStream({ cancel });
    },
  }));
  const pdf = { getPage, numPages: 5 } as unknown as PDFDocumentProxy;
  const work = searchPdf(pdf, "test", controller.signal, first);
  await ready;
  // The caller can abort with any value. PDF.js only accepts an Error on the
  // worker channel, while the search caller should still see its own reason.
  controller.abort("drawer closed");
  await expect(work).rejects.toBe(controller.signal.reason);
  expect(first).not.toHaveBeenCalled();
  expect(getPage).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledWith(expect.any(Error));
});
