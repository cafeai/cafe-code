import { describe, expect, it } from "vitest";
import { chatMarkdownSource } from "./chatMarkdownSource";
import { layoutStreamingMarkdown } from "./streamingMarkdown";

// Positions are piece-local. Compare the actual parsed content and nesting
// against a single document as well as checking lossless source assembly.
function parsed(sources: string[]) {
  const children = sources.flatMap((text) => chatMarkdownSource.parse(text).children);
  return JSON.stringify(children, (key, value) => (key === "position" ? undefined : value));
}

describe("streamed Markdown layout", () => {
  const paragraph = "A **long** paragraph with inline $x+y$. ".repeat(9);
  it("reuses committed blocks as a tail grows, including after the final marker", () => {
    const text = paragraph + "\n\n# Heading";
    const initial = layoutStreamingMarkdown(text, true, null);
    expect(initial.pieces).toHaveLength(2);
    const more = layoutStreamingMarkdown(text + " and more", true, initial);
    expect(more.pieces[0]).toBe(initial.pieces[0]);
    expect(more.pieces[1]?.text).toBe("# Heading and more");
    expect(layoutStreamingMarkdown(more.source, false, more)).toBe(more);
    const corrected = layoutStreamingMarkdown("Replacement", false, more);
    expect(corrected.pieces).toEqual([{ start: 0, text: "Replacement" }]);
  });

  it.each([
    "~~~js\n" + paragraph + "\n\nconst a=1;\n~~~",
    "$$\n" + "x + ".repeat(80) + "\n\ny\n$$",
    "- " + paragraph + "\n\n  * inner\n\n  * next",
    "> " + paragraph + "\n>\n> second",
    "    " + paragraph + "\n\n    code",
    "| key | description |\n| --- | --- |\n| 1 | " + paragraph + " |",
    "~~~mermaid\ngraph LR\n\n" + "A --> B\n".repeat(40) + "~~~",
  ])("preserves complete top-level nodes and their containers %#", (body) => {
    const source = paragraph + "\n\n" + body + "\n\nAfter";
    const parts = layoutStreamingMarkdown(source, true, null).pieces.map((piece) => piece.text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(source);
    expect(parsed(parts)).toBe(parsed([source]));
  });

  it("keeps loaded images under a single parent when later references arrive", () => {
    const text = paragraph + "\n\n![preview](./result.png)";
    const initial = layoutStreamingMarkdown(text, true, null);
    expect(initial.pieces).toHaveLength(1);
    const extended = layoutStreamingMarkdown(text + "\n\n[more]: /next", true, initial);
    expect(extended.pieces).toHaveLength(1);
  });

  it("never cuts inside an unfinished fence and invalidates pieces for a later link or footnote definition", () => {
    const open = "~~~\n" + paragraph + "\n\nunclosed";
    expect(layoutStreamingMarkdown(open, true, null).pieces).toHaveLength(1);
    const initial = layoutStreamingMarkdown(
      "[a][target] [^note] " + paragraph + "\n\nMore",
      true,
      null,
    );
    expect(initial.pieces).toHaveLength(2);
    for (const definition of ["[target]: https://example.org", "[^note]: note"]) {
      const text = initial.source + "\n\n" + definition;
      expect(layoutStreamingMarkdown(text, true, initial).pieces).toEqual([{ start: 0, text }]);
    }
  });
});
