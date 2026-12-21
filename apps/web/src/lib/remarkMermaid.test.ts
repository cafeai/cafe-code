import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";

import { normalizeChatMarkdownMath } from "./chatMarkdownMath";
import { remarkChatMath } from "./remarkChatMath";
import { remarkMermaid } from "./remarkMermaid";

const renderChatMathMarkdown = (text: string) =>
  renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfm, remarkChatMath],
      },
      normalizeChatMarkdownMath(text),
    ),
  );

function renderMarkdown(text: string) {
  const fences: Array<{ source: string; complete: boolean }> = [];
  const html = renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfm, remarkChatMath, remarkMermaid],
        components: {
          code({ node, children }) {
            const source = node?.properties["data-mermaid-source"];
            if (typeof source === "string") {
              fences.push({
                source,
                complete: node?.properties["data-mermaid-complete"] === "true",
              });
            }
            return createElement("code", {}, children);
          },
        },
      },
      text,
    ),
  );
  return { html, fences };
}

describe("remarkMermaid", () => {
  it.each(["```", "~~~", "````", "~~~~"])(
    "recognizes a matching or longer %s closer independently of following output",
    (marker) => {
      const result = renderMarkdown(
        `${marker}mermaid title\ngraph TD\n  A --> B\n${marker}${marker[0]}\n\nMore output`,
      );
      expect(result.fences).toEqual([{ source: "graph TD\n  A --> B", complete: true }]);
      expect(result.html).toContain("<p>More output</p>");
    },
  );

  it("tracks each diagram's fence independently while later content remains incomplete", () => {
    expect(
      renderMarkdown(
        "```mermaid\ngraph TD\n  A --> B\n```\n\nStill writing\n\n~~~mermaid\nsequenceDiagram",
      ).fences,
    ).toEqual([
      { source: "graph TD\n  A --> B", complete: true },
      { source: "sequenceDiagram", complete: false },
    ]);
  });

  it("waits for the whole closing marker as a fence streams in", () => {
    const prefix = "````mermaid\ngraph LR\n  A --> B\n";
    for (let markerLength = 0; markerLength <= 4; markerLength += 1) {
      expect(renderMarkdown(prefix + "`".repeat(markerLength)).fences).toEqual([
        {
          source: `graph LR\n  A --> B${markerLength > 0 && markerLength < 4 ? `\n${"`".repeat(markerLength)}` : ""}`,
          complete: markerLength === 4,
        },
      ]);
    }
  });

  it.each(["``", "~~~", "``` followed by text", "    ```", '  A["```"] --> B', "%% ```"])(
    "does not treat closing-like source as a fence: %s",
    (line) => {
      expect(renderMarkdown(`\`\`\`mermaid\ngraph LR\n${line}`).fences).toEqual([
        { source: `graph LR\n${line}`, complete: false },
      ]);
    },
  );

  it("uses container-aware parser evidence for nested blockquote/list fences", () => {
    expect(
      renderMarkdown(
        "> 1. Diagram\n>\n>    ~~~~mermaid\n>    graph TD\n>      A --> B\n>    ~~~~~\n>\n>    Continued",
      ).fences,
    ).toEqual([{ source: "graph TD\n  A --> B", complete: true }]);
  });

  it("keeps a diagram incomplete when its container ends without a closer", () => {
    const result = renderMarkdown(
      "> ```mermaid\n> graph TD\n>   A --> B\n\nOutside the quote\n\n```text\nordinary\n```",
    );
    expect(result.fences).toEqual([{ source: "graph TD\n  A --> B", complete: false }]);
    expect(result.html).toContain("<p>Outside the quote</p>");
  });

  it("preserves source whitespace and escapes without the HAST display newline", () => {
    const source = 'graph TD\n  A["<b>literal</b> & \\path $5"] --> B\n\n';
    const result = renderMarkdown(`\`\`\`mermaid\n${source}\n\`\`\``);
    expect(result.fences).toEqual([{ source, complete: true }]);
    expect(result.html).toContain("&lt;b&gt;literal&lt;/b&gt;");
    expect(result.html).not.toContain("<b>");
  });

  it("retains empty and unterminated fences as explicitly tagged source", () => {
    expect(renderMarkdown("```mermaid\n```").fences).toEqual([{ source: "", complete: true }]);
    expect(renderMarkdown("```mermaid").fences).toEqual([{ source: "", complete: false }]);
  });

  it("does not infer diagrams from unlabeled code, other languages or inline source", () => {
    const result = renderMarkdown(
      [
        "```",
        "graph TD",
        "  A --> B",
        "```",
        "",
        "```text",
        "graph TD",
        "  A --> B",
        "```",
        "",
        "```mermaid-extra",
        "graph TD",
        "  A --> B",
        "```",
        "",
        "```merm&#97;id",
        "graph TD",
        "  A --> B",
        "```",
        "",
        "`mermaid graph TD`",
        "",
        "    graph TD",
        "      A --> B",
        "",
        "$x^2$ and [guide](https://example.com/guide)",
      ].join("\n"),
    );
    expect(result.fences).toEqual([]);
    expect(result.html).toContain('href="https://example.com/guide"');
  });
});

describe("remarkChatMath", () => {
  it.each([
    "$5 and $10",
    "$3.36 per push and $0.06 per check",
    "$12.13 of recorded usage, with $0 net charges",
    "$1,200.50–$2,000.00",
    "$0.13, $0.33, and $1.05",
  ])("keeps currency literal: %s", (text) => {
    expect(renderChatMathMarkdown(text)).toBe(`<p>${text}</p>`);
  });

  it("preserves bold prices and links instead of swallowing Markdown into math", () => {
    expect(
      renderChatMathMarkdown(
        "**$3.36 per push**—see [pricing](https://example.com/prices). A check costs **$0.06**.",
      ),
    ).toBe(
      '<p><strong>$3.36 per push</strong>—see <a href="https://example.com/prices">pricing</a>. A check costs <strong>$0.06</strong>.</p>',
    );
  });

  it.each([
    "$x$",
    "$2$",
    "$2 + 2 = 4$",
    "$ x + 1 $",
    "$2\\pi r$",
    "$2 ** 3$",
    "$2 \\text{** literal stars **}$",
    "$\\text{price is }5$",
    "\\(x + 1\\)",
  ])("preserves inline formulas: %s", (text) => {
    expect(renderChatMathMarkdown(`An inline formula: ${text}.`)).toContain(
      'class="language-math math-inline"',
    );
  });

  it.each([
    "$5 and $x$",
    "**$5** and **$x$**",
    "**$5 per item** and **$x$**",
    "$x$ costs $5, while $y$ costs $10.",
    "$5 and $10; compute $2 + 2 = 4$.",
  ])("keeps prices separate from formulas: %s", (text) => {
    const rendered = renderChatMathMarkdown(text);
    expect(rendered).toContain("$5");
    expect(rendered).toContain('class="language-math math-inline"');
    expect(rendered).not.toMatch(/math-inline">5/u);
  });

  it("preserves currency through partial streamed messages", () => {
    const text = "Cost **$3.36 per push** and **$0.06** per check.";
    for (let length = 1; length <= text.length; length += 1) {
      expect(renderChatMathMarkdown(text.slice(0, length))).not.toContain("language-math");
    }
  });

  it("leaves escaped dollars, code, link destinations, and display equations intact", () => {
    const rendered = renderChatMathMarkdown(
      [
        "Escaped: \\$5 and \\$10. Code: `$5 and $10`.",
        "",
        "[price](https://example.com/$5) and <https://example.com/$10>",
        "",
        "```text",
        "$5 and $10",
        "```",
        "",
        "$$",
        "2 + 2 = 4",
        "$$",
      ].join("\n"),
    );
    expect(rendered).toContain("Escaped: $5 and $10. Code: <code>$5 and $10</code>.");
    expect(rendered).toContain('href="https://example.com/$5"');
    expect(rendered).toContain('href="https://example.com/$10"');
    expect(rendered).toContain('<code class="language-text">$5 and $10\n</code>');
    expect(rendered).toContain('<code class="language-math math-display">2 + 2 = 4</code>');
  });
});
