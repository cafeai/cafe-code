import { expect } from "vitest";
import { createMermaidPng } from "../lib/imageExport";
import type { MermaidResult } from "../lib/mermaid/renderService";

export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export function parsedSvg(svg: string): Document {
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(parsed.querySelector("parsererror")).toBeNull();
  expect(parsed.querySelector("foreignObject, script, image, a, use, animate, set")).toBeNull();
  for (const element of parsed.querySelectorAll("*")) {
    for (const attribute of element.attributes) {
      expect(attribute.name).not.toMatch(/^(?:on|href$|xlink:|xml:base$)/i);
      expect(attribute.value).not.toMatch(/(?:NaN|Infinity)/);
    }
  }
  return parsed;
}

export function textLabels(parsed: Document): string {
  const copy = parsed.cloneNode(true) as Document;
  for (const style of copy.querySelectorAll("style")) style.remove();
  // Native wrapping can place consecutive words in separate tspans. Joining
  // actual text nodes preserves those word boundaries instead of inventing a
  // missing-label failure from textContent's separator-free concatenation.
  const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
  const labels: string[] = [];
  while (walker.nextNode()) labels.push(walker.currentNode.textContent ?? "");
  return labels.join(" ").replace(/\s+/g, " ");
}

export async function decodeSvg(svg: string): Promise<void> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    expect(image.naturalWidth).toBeGreaterThan(0);
    expect(image.naturalHeight).toBeGreaterThan(0);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function pngPixels(blob: Blob): Promise<Pixels> {
  expect(blob.type).toBe("image/png");
  expect(Array.from(new Uint8Array(await blob.slice(0, 8).arrayBuffer()))).toEqual([
    137, 80, 78, 71, 13, 10, 26, 10,
  ]);
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return {
      width: canvas.width,
      height: canvas.height,
      data: context.getImageData(0, 0, canvas.width, canvas.height).data,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function expectDrawingSurvivesPng(result: MermaidResult, theme: "light" | "dark") {
  const original = await pngPixels(
    await createMermaidPng(result, theme, new AbortController().signal),
  );
  expect(original.width).toBe(Math.ceil(result.width));
  expect(original.height).toBe(Math.ceil(result.height));
  const parsed = parsedSvg(result.svg);
  for (const shape of parsed.querySelectorAll(
    "path, rect, circle, ellipse, line, polygon, polyline",
  ))
    shape.remove();
  // This negative control retains the exact title, labels, original viewBox,
  // styles and image background. Text alone must not qualify an absent diagram
  // drawing, and a corner/background comparison cannot mistake a section tint
  // for the semantic geometry checked separately by each family fixture.
  const withoutDrawing = await pngPixels(
    await createMermaidPng(
      { ...result, svg: new XMLSerializer().serializeToString(parsed.documentElement) },
      theme,
      new AbortController().signal,
    ),
  );
  expect(withoutDrawing.width).toBe(original.width);
  expect(withoutDrawing.height).toBe(original.height);
  expect(original.data[3]).toBe(255);
  expect(original.data.at(-1)).toBe(255);
  let changed = 0;
  for (let offset = 0; offset < original.data.length; offset += 4) {
    if (
      Math.max(
        Math.abs(original.data[offset]! - withoutDrawing.data[offset]!),
        Math.abs(original.data[offset + 1]! - withoutDrawing.data[offset + 1]!),
        Math.abs(original.data[offset + 2]! - withoutDrawing.data[offset + 2]!),
      ) > 16
    )
      changed++;
  }
  expect(changed, "PNG omitted retained native diagram drawing").toBeGreaterThan(100);
}
