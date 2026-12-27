import type { PDFDocumentProxy } from "pdfjs-dist";
import { expect, it, vi } from "vitest";
import { pdfLinks, resolvePdfDestination } from "./pdfLinks";

const page = {
  width: 200,
  height: 100,
  // Crop the sheet at (10, 20) and rotate it through 90 degrees.
  convertToViewportPoint: (x: number, y: number) => [y - 20, x - 10],
  convertToPdfPoint: (x: number, y: number) => [y + 10, x + 20],
};
const link = { subtype: "Link", annotationFlags: 0, rect: [30, 40, 60, 90] };
const source = { pageNumber: 4, numPages: 10 };

it("allows only resolved web links and visible, unambiguous destinations", () => {
  const url = "https://example.org/paper?x=1#section";
  const inputs = [
    { url },
    { url: "http://example.org" },
    { dest: "section" },
    { unsafeUrl: url },
    { url: "//example.org" },
    { url: "file:///report" },
    { url: "mailto:a@example.org" },
    { url: "javascript:alert(1)" },
    { url: "data:text/html,hello" },
    { url: "https://name:pass@example.org" },
    { url: "https://example.org\n@another.org" },
    { url: "https:\\example.org" },
    { url: "https://example.org/" + "a".repeat(8192) },
    { url, dest: "section" },
    { url, newWindow: false },
    { url, actions: { U: [] } },
    { url, attachment: {} },
    { url, action: "Print" },
    { url, noHTML: true },
    { url, subtype: "Widget" },
    { url, annotationFlags: 1 },
    { url, annotationFlags: 2 },
    { url, annotationFlags: 32 },
    { url, rect: [50, 50, NaN, 100] },
    { url, rect: [50, 50, 50, 100] },
    { url, rect: [-120, -50, 0, 1] },
    { dest: "x".repeat(2049) },
    { dest: [1, { name: "FitH" }, Infinity] },
    { dest: [-1, { name: "Fit" }] },
    { dest: [{ num: 0, gen: 0 }, { name: "Fit" }] },
    { dest: [0, { name: "Execute" }] },
  ];
  const regions = pdfLinks(
    inputs.map((data) => Object.assign({}, link, data)),
    page,
    source,
  );
  expect(regions.map((region) => region.target)).toEqual([
    { kind: "web", url },
    { kind: "web", url: "http://example.org/" },
    { kind: "internal", destination: "section" },
  ]);
});

it("limits named actions to in-range page movement relative to the clicked sheet", () => {
  const actions = ["FirstPage", "PrevPage", "NextPage", "LastPage", "Print", "GoBack"].map(
    (action) => Object.assign({ action }, link),
  );
  expect(pdfLinks(actions, page, source).map((region) => region.target)).toEqual(
    [0, 2, 4, 9].map((index) => ({ kind: "internal", destination: { page: index } })),
  );
  expect(pdfLinks(actions, page, { pageNumber: 1, numPages: 1 })).toHaveLength(2);
});

it("clips wrapped links to the rotated crop box and bounds resident hit regions", () => {
  const quadPoints = new Float32Array([
    0, 120, 35, 120, 0, 70, 35, 70, 60, 70, 85, 70, 60, 20, 85, 20,
  ]);
  const wrapped = { ...link, dest: [1, { name: "Fit" }], quadPoints };
  const regions = pdfLinks([wrapped], page, source);
  expect(regions).toMatchObject([
    { left: 0.25, top: 0, width: 0.25, height: 0.25 },
    { left: 0, top: 0.5, width: 0.25, height: 0.25 },
  ]);
  expect(
    pdfLinks(
      Array.from({ length: 1000 }, () => ({ ...wrapped })),
      page,
      source,
    ),
  ).toHaveLength(256);
});

it("resolves named and explicit destinations on demand in the target page's coordinates", async () => {
  const ref = { num: 91, gen: 0 };
  const getDestination = vi.fn().mockResolvedValue([ref, { name: "XYZ" }, 35, 120, 4]);
  const getPageIndex = vi.fn().mockResolvedValue(8);
  const getPage = vi.fn().mockResolvedValue({ getViewport: () => page });
  const document = {
    getDestination,
    getPageIndex,
    getPage,
    numPages: 10,
  } as unknown as PDFDocumentProxy;
  const { signal } = new AbortController();
  const resolve = async (dest: unknown) => {
    const target = pdfLinks([{ ...link, dest }], page, source)[0]?.target;
    if (target?.kind !== "internal") throw new Error("Expected internal link");
    return resolvePdfDestination(document, target.destination, signal);
  };
  expect(getPage).not.toHaveBeenCalled();
  expect(await resolve("section")).toMatchObject({ number: 9, point: { x: 0.5, y: 0.25 } });
  expect(getPageIndex).toHaveBeenCalledWith(ref);
  expect(getPage).toHaveBeenCalledWith(9);
  expect(await resolve([0, { name: "FitR" }, 35, 70, 60, 120])).toMatchObject({
    number: 1,
    point: { x: 0.25, y: 0.25 },
  });
  expect(await resolve([2, { name: "FitH" }, 70])).toMatchObject({
    number: 3,
    point: { x: 0.25, y: 0 },
  });
  expect(await resolve([10, { name: "Fit" }])).toBeNull();
  expect(getPage).toHaveBeenCalledTimes(3);
  expect(getDestination).toHaveBeenCalledExactlyOnceWith("section");
});

it("ignores missing targets and retires delayed worker results on superseding navigation", async () => {
  const owner = new AbortController();
  const getDestination = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValue([0, { name: "Fit" }]);
  const getPage = vi.fn();
  const document = { getDestination, getPage, numPages: 2 } as unknown as PDFDocumentProxy;
  expect(await resolvePdfDestination(document, "missing", owner.signal)).toBeNull();
  const work = resolvePdfDestination(document, "late", owner.signal);
  owner.abort();
  expect(await work).toBeNull();
  expect(getPage).not.toHaveBeenCalled();
});
