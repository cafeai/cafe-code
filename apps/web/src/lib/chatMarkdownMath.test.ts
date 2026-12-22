import { ProviderDriverKind } from "@cafecode/contracts";
import { describe, expect, it, vi } from "vitest";
import katex from "katex";
import {
  isWholeMessageSelection,
  normalizeClipboardComparisonText,
  prepareChatMessageMarkdownCopyText,
} from "./chatClipboard";
import { normalizeChatMarkdownMath } from "./chatMarkdownMath";
import { normalizeAroundMermaidFences } from "./chatMarkdownMermaid";
import { normalizeCodexCitationMarkers } from "./codexCitations";

describe("math normalization around file links", () => {
  it.each([
    String.raw`$\texttt{[f](a_b)}$`,
    String.raw`$\texttt{[f](a_b.md)}$`,
    String.raw`$$\texttt{[f](a_b.md)}$$`,
    String.raw`\(\texttt{[f](a_b.md)}\)`,
    String.raw`\[\texttt{[f](a_b.md)}\]`,
  ])("keeps math-only text repairs after restoring link-shaped content: %s", (formula) => {
    const normalized = normalizeChatMarkdownMath(
      `The identifier below reads ${formula} in this formula.`,
    );
    expect(normalized).toContain(String.raw`\texttt{[f](a\_b`);
    const body = normalized.match(/\${1,2}([^$]+)\${1,2}/)?.[1] ?? "";
    expect(body).toContain(String.raw`\texttt{[f](a\_b`);
    expect(() => katex.renderToString(body, { throwOnError: true, trust: false })).not.toThrow();
  });

  it("keeps standalone link-shaped equations available to the existing math classifier", () => {
    expect(normalizeChatMarkdownMath("[f](x^2)")).toBe("$$\n[f](x^2)\n$$");
  });

  it("leaves a math-looking filename intact while repairing real adjacent math", () => {
    const link = String.raw`[Review](</home/example/repo/$\texttt{source_identifier}$.md>)`;
    expect(
      normalizeChatMarkdownMath(link + "\n\n" + String.raw`Compute $\texttt{source_identifier}$.`),
    ).toBe(link + "\n\n" + String.raw`Compute $\texttt{source\_identifier}$.`);
  });
  it.each(["math", "tex", "latex"])(
    "keeps equation-shaped link syntax in %s fences available to math normalization",
    (language) => {
      expect(normalizeChatMarkdownMath([`\`\`\`${language}`, "[f](x^2)", "```"].join("\n"))).toBe(
        "$$\n[f](x^2)\n$$",
      );
      expect(
        normalizeChatMarkdownMath(
          [`\`\`\`${language}`, String.raw`[f](\texttt{source_id})`, "```"].join("\n"),
        ),
      ).toBe("$$\n" + String.raw`[f](\texttt{source\_id})` + "\n$$");
    },
  );

  it("keeps ordinary and unterminated equation fences as literal source beside real links", () => {
    const link = String.raw`[Review](src/review\(final\).md)`;
    const ordinary = ["```text", "[f](x^2)", "```", "", link].join("\n");
    const incomplete = [link, "", "```math", "[f](x^2)"].join("\n");
    expect(normalizeChatMarkdownMath(ordinary)).toBe(ordinary);
    expect(normalizeChatMarkdownMath(incomplete)).toBe(incomplete);
  });
  it.each([
    String.raw`[Review](/home/example/repo/review\(final\).md)`,
    String.raw`[Review](</Users/example/repo/review\(final\).md>)`,
    String.raw`[Review](src/review\(final\).md:2:7)`,
    String.raw`[Review](src/review\(final\).md#L2C7)`,
    String.raw`[Review](review\(final\).md#L2C7)`,
    String.raw`[Review](<C:\repo\review packets\(final).md>)`,
    String.raw`[Review](https://example.com/review\(final\)?cost=$5)`,
    "[Review][notes]\n\n" + String.raw`[notes]: <C:\repo\.docs\review\(final).md>`,
    String.raw`> [Review][notes]` +
      "\n>\n> " +
      String.raw`[notes]: </home/example/repo/review\(final\).md>`,
  ])("preserves destination escapes while normalizing surrounding TeX: %s", (link) => {
    expect(normalizeChatMarkdownMath(`${link}\n\nCompute \\(x + 1\\).`)).toBe(
      `${link}\n\nCompute $x + 1$.`,
    );
  });

  it("preserves code-fence context and restores collision-free destination tokens", () => {
    const source = [
      "CAFELINKDESTINATION0X0END CAFELINKDESTINATION1X0END",
      "```text",
      String.raw`[Review](src/review\(final\).md)`,
      String.raw`\(literal code\)`,
      "```",
    ].join("\n");
    expect(normalizeChatMarkdownMath(source)).toBe(source);
  });
});

describe("normalizeChatMarkdownMath", () => {
  it("does not apply TeX repairs to prose between currency amounts", () => {
    const text =
      "Cost $5; literal \\texttt{prose_identifier}; then $10. Math: $\\texttt{math_identifier}$.";
    expect(normalizeChatMarkdownMath(text)).toBe(
      "Cost $5; literal \\texttt{prose_identifier}; then $10. Math: $\\texttt{math\\_identifier}$.",
    );
  });

  it("converts Codex-style fenced math blocks to display math", () => {
    expect(
      normalizeChatMarkdownMath(
        [
          "The equation is:",
          "",
          "```math",
          "E = mc^2",
          "```",
          "",
          "and the related identity is:",
          "",
          "```tex",
          "a^2 + b^2 = c^2",
          "```",
        ].join("\n"),
      ),
    ).toBe(
      [
        "The equation is:",
        "",
        "$$",
        "E = mc^2",
        "$$",
        "",
        "and the related identity is:",
        "",
        "$$",
        "a^2 + b^2 = c^2",
        "$$",
      ].join("\n"),
    );
  });

  it("leaves non-math code fences alone", () => {
    const markdown = ["```text", "input -> transform -> output", "```"].join("\n");
    expect(normalizeChatMarkdownMath(markdown)).toBe(markdown);
  });

  it("preserves mixed LaTeX document source instead of parsing it as one equation", () => {
    const markdown = [
      "Replace the source with:",
      "",
      "```latex",
      "Equation \\eqref{eq:composition} is the compatibility condition for",
      "\\eqref{eq:addition}. With the selected convention",
      "\\[",
      "q(x,y)=h(x+y)-h(x)-h(y)",
      "\\]",
      "from \\eqref{eq:prior-result}, the section satisfies $r=-q$.",
      "",
      "\\begin{proposition}[Compatibility]",
      "Let $A$ and $D$ be additive groups.",
      "\\end{proposition}",
      "```",
    ].join("\n");

    expect(normalizeChatMarkdownMath(markdown)).toBe(markdown);
  });

  it("waits for a fenced equation to close before converting it to display math", () => {
    const streamingMarkdown = ["```latex", "s_1=a_1+b_1+\\frac{a_0^p+b_0^p}{p}."].join("\n");

    expect(normalizeChatMarkdownMath(streamingMarkdown)).toBe(streamingMarkdown);
  });

  it("converts Claude-style slash delimiters to dollar delimiters", () => {
    expect(
      normalizeChatMarkdownMath(
        "For every \\(x\\), the quadratic formula is \\[x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}.\\]",
      ),
    ).toBe(
      [
        "For every $x$, the quadratic formula is ",
        "",
        "$$",
        "x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}.",
        "$$",
      ].join("\n"),
    );
  });

  it("preserves list indentation around standalone slash display math", () => {
    expect(
      normalizeChatMarkdownMath(
        [
          "1. **Readback equality**",
          "   \\[",
          "   \\mathrm{CvSOrdinaryLimit}(f,\\lambda)",
          "   =",
          "   \\mathrm{WeilPacket}(f,\\lambda)",
          "   \\]",
          "   for the actual zeta test-function class.",
        ].join("\n"),
      ),
    ).toBe(
      [
        "1. **Readback equality**",
        "   $$",
        "   \\mathrm{CvSOrdinaryLimit}(f,\\lambda)",
        "   =",
        "   \\mathrm{WeilPacket}(f,\\lambda)",
        "   $$",
        "   for the actual zeta test-function class.",
      ].join("\n"),
    );
  });

  it("wraps standalone raw TeX paragraphs as display math", () => {
    expect(
      normalizeChatMarkdownMath(
        ["More explicitly:", "", "\\sum_{i=1}^n i = \\frac{n(n+1)}{2}", ""].join("\n"),
      ),
    ).toBe(["More explicitly:", "", "$$", "\\sum_{i=1}^n i = \\frac{n(n+1)}{2}", "$$"].join("\n"));
  });

  it("normalizes multiline dollar-display blocks with inline delimiters", () => {
    expect(
      normalizeChatMarkdownMath(
        [
          "Substituting this in:",
          "",
          "$$\\int_1^\\infty \\left[\\frac{\\sqrt t-1}{2}+\\sqrt t\\,\\psi(t)\\right]t^{-s/2-1}\\,dt",
          "= \\frac12\\int_1^\\infty\\!\\left(t^{-\\frac{s+1}{2}}-t^{-\\frac{s}{2}-1}\\right)dt \\;+\\; \\int_1^\\infty \\psi(t)\\,t^{-\\frac{s+1}{2}}\\,dt.$$",
        ].join("\n"),
      ),
    ).toBe(
      [
        "Substituting this in:",
        "",
        "$$",
        "\\int_1^\\infty \\left[\\frac{\\sqrt t-1}{2}+\\sqrt t\\,\\psi(t)\\right]t^{-s/2-1}\\,dt",
        "= \\frac12\\int_1^\\infty\\!\\left(t^{-\\frac{s+1}{2}}-t^{-\\frac{s}{2}-1}\\right)dt \\;+\\; \\int_1^\\infty \\psi(t)\\,t^{-\\frac{s+1}{2}}\\,dt.",
        "$$",
      ].join("\n"),
    );
  });

  it("does not rewrite dollar display delimiters inside non-math code fences", () => {
    const markdown = ["```text", "$$x=1", "y=2$$", "```"].join("\n");
    expect(normalizeChatMarkdownMath(markdown)).toBe(markdown);
  });

  it("keeps normal prose with incidental TeX macros as prose", () => {
    const markdown =
      "A short inline expression \\(x+1\\) should not turn the paragraph into a block.";
    expect(normalizeChatMarkdownMath(markdown)).toBe(
      "A short inline expression $x+1$ should not turn the paragraph into a block.",
    );
  });

  it("keeps display-style math inside GFM table rows inline", () => {
    expect(
      normalizeChatMarkdownMath(
        [
          "| Case | Expression |",
          "|---|---|",
          "| Display dollars | $$\\prod_{j=1}^{1234567890}\\frac{a_j}{b_j}$$ |",
          "| Slash display | \\[x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}\\] |",
        ].join("\n"),
      ),
    ).toBe(
      [
        "| Case | Expression |",
        "|---|---|",
        "| Display dollars | $\\prod_{j=1}^{1234567890}\\frac{a_j}{b_j}$ |",
        "| Slash display | $x=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}$ |",
      ].join("\n"),
    );
  });

  it("preserves standalone one-line display math containing pipe characters", () => {
    const cases = [
      { input: "$$ |x| = 1 $$", expectedBody: "|x| = 1" },
      { input: "\\[P(A|B) = 1\\]", expectedBody: "P(A|B) = 1" },
      {
        input: "$$ \\|x\\|_2 = \\sqrt{x_1^2 + x_2^2} $$",
        expectedBody: "\\|x\\|_2 = \\sqrt{x_1^2 + x_2^2}",
      },
      {
        input: "\\[ P(A|B) = \\frac{P(A \\cap B)}{P(B)} \\]",
        expectedBody: "P(A|B) = \\frac{P(A \\cap B)}{P(B)}",
      },
      {
        input: "$$ \\left| x \\right| \\le 1 $$",
        expectedBody: "\\left| x \\right| \\le 1",
      },
    ];

    for (const { input, expectedBody } of cases) {
      const normalized = normalizeChatMarkdownMath(input);
      expect(normalized).not.toContain("$$\n$");
      expect(normalized.trim().startsWith("$$\n")).toBe(true);
      expect(normalized.trim().endsWith("\n$$")).toBe(true);
      const body = normalized.trim().slice(3, -3).trim();
      expect(body).toBe(expectedBody);
      expect(() =>
        katex.renderToString(body, { displayMode: true, throwOnError: true, trust: false }),
      ).not.toThrow();
    }
  });

  it("preserves consecutive pipe-containing display math lines and normalizes a following real GFM table", () => {
    const markdown = [
      "$$ |x| = 1 $$",
      "\\[P(A|B) = 1\\]",
      "$$ \\|v\\|_2 = 1 $$",
      "$$ \\left| x \\right| = 1 $$",
      "| Case | Expression |",
      "|---|---|",
      "| Header | $$x^2 + 1$$ |",
    ].join("\n");

    const normalized = normalizeChatMarkdownMath(markdown);
    expect(normalized).toBe(
      [
        "$$",
        " |x| = 1 ",
        "$$",
        "$$",
        "P(A|B) = 1",
        "$$",
        "$$",
        " \\|v\\|_2 = 1 ",
        "$$",
        "$$",
        " \\left| x \\right| = 1 ",
        "$$",
        "| Case | Expression |",
        "|---|---|",
        "| Header | $x^2 + 1$ |",
      ].join("\n"),
    );
  });

  it("normalizes display math in pipe-optional, header, list, and blockquote GFM tables while preserving code", () => {
    expect(
      normalizeChatMarkdownMath(
        [
          "Case | $$a + b$$",
          "--- | ---",
          "Row | \\[x = 1\\]",
          "Code | `$$literal$$` and $$y = 2$$",
        ].join("\n"),
      ),
    ).toBe(
      ["Case | $a + b$", "--- | ---", "Row | $x = 1$", "Code | `$$literal$$` and $y = 2$"].join(
        "\n",
      ),
    );

    expect(
      normalizeChatMarkdownMath(
        [
          "- | Case | $$h = 1$$ |",
          "  |---|---|",
          "  | Row | $$x = 1$$ |",
          "",
          "> | Case | Expression |",
          "> |---|---|",
          "> | Row | \\[y = 2\\] |",
        ].join("\n"),
      ),
    ).toBe(
      [
        "- | Case | $h = 1$ |",
        "  |---|---|",
        "  | Row | $x = 1$ |",
        "",
        "> | Case | Expression |",
        "> |---|---|",
        "> | Row | $y = 2$ |",
      ].join("\n"),
    );
  });

  it("does not produce broken nested math while a streaming table header awaits its delimiter row", () => {
    const outerPipeHeader = "| Case | $$x = 1$$ |";
    expect(normalizeChatMarkdownMath(outerPipeHeader)).toBe(outerPipeHeader);

    const pipeOptionalHeader = "a | $$x = 1$$ | b";
    expect(normalizeChatMarkdownMath(pipeOptionalHeader)).toBe(pipeOptionalHeader);

    const slashHeader = "| Case | \\[x = 1\\] |";
    const normalizedSlashHeader = normalizeChatMarkdownMath(slashHeader);
    expect(normalizedSlashHeader).not.toContain("$$\n$");
    expect(normalizedSlashHeader).toContain("$$\nx = 1\n$$");

    const unclosedHeader = "| Case | $$x = 1";
    expect(normalizeChatMarkdownMath(unclosedHeader)).toBe(unclosedHeader);
  });

  it("does not rewrite display math delimiters inside non-math code fences", () => {
    const markdown = ["```text", "| Literal | $$x=1$$ |", "```"].join("\n");
    expect(normalizeChatMarkdownMath(markdown)).toBe(markdown);
  });

  it("does not rewrite slash display delimiters inside non-math code fences", () => {
    const markdown = ["```text", "\\[", "x=1", "\\]", "```"].join("\n");
    expect(normalizeChatMarkdownMath(markdown)).toBe(markdown);
  });

  it("repairs literal provider identifiers inside texttt math commands", () => {
    const normalized = normalizeChatMarkdownMath(
      [
        "\\[",
        "\\rho^{\\rm structural}_{ij}",
        " =S^{\\rm structural}_{ij}",
        "  \\frac{\\eta}{1-\\eta},",
        "\\qquad",
        "\\eta=\\texttt{composed_relative_uncertainty}.",
        "\\]",
        "",
        "\\[",
        "m_-=\\texttt{probability_denominator_lower},",
        "\\qquad d_-=\\texttt{denominator_lower}.",
        "\\]",
      ].join("\n"),
    );

    expect(normalized).toBe(
      [
        "$$",
        "\\rho^{\\rm structural}_{ij}",
        " =S^{\\rm structural}_{ij}",
        "  \\frac{\\eta}{1-\\eta},",
        "\\qquad",
        "\\eta=\\texttt{composed\\_relative\\_uncertainty}.",
        "$$",
        "",
        "$$",
        "m_-=\\texttt{probability\\_denominator\\_lower},",
        "\\qquad d_-=\\texttt{denominator\\_lower}.",
        "$$",
      ].join("\n"),
    );

    const displayExpressions = normalized
      .split("$$")
      .filter((segment) => segment.trim().length > 0)
      .map((segment) => segment.trim());
    for (const expression of displayExpressions) {
      expect(() =>
        katex.renderToString(expression, { strict: false, throwOnError: true, trust: false }),
      ).not.toThrow();
    }
  });

  it("limits texttt repairs to math and preserves existing escapes", () => {
    const markdown = [
      "Literal prose: \\texttt{prose_identifier}.",
      "Inline code: `$\\texttt{code_identifier}$`.",
      "",
      "```text",
      "$\\texttt{fenced_identifier}$",
      "```",
      "",
      "Math: $\\texttt{new_identifier} + \\texttt{already\\_escaped}$.",
    ].join("\n");

    expect(normalizeChatMarkdownMath(markdown)).toBe(
      [
        "Literal prose: \\texttt{prose_identifier}.",
        "Inline code: `$\\texttt{code_identifier}$`.",
        "",
        "```text",
        "$\\texttt{fenced_identifier}$",
        "```",
        "",
        "Math: $\\texttt{new\\_identifier} + \\texttt{already\\_escaped}$.",
      ].join("\n"),
    );
  });
});

describe("chatClipboard", () => {
  it("normalizes provider math syntax into Markdown math for clipboard copy", () => {
    expect(
      prepareChatMessageMarkdownCopyText("```math\nx^2 + y^2 = z^2\n```", {
        provider: ProviderDriverKind.make("claude"),
      }),
    ).toBe("$$\nx^2 + y^2 = z^2\n$$");
  });

  it("strips hidden Codex citation markers from Markdown clipboard copy", () => {
    expect(
      prepareChatMessageMarkdownCopyText("See this \uE200cite\uE202turn1search0\uE201.", {
        provider: ProviderDriverKind.make("codex"),
      }),
    ).toBe("See this.");
  });

  it("copies file citations as ordinary links and preserves math in the same message", () => {
    const citation = ':codex-file-citation{path="reports/price $5.pdf" purpose="source"}';
    expect(
      prepareChatMessageMarkdownCopyText(`See ${citation} for \\(x^2\\).`, {
        provider: ProviderDriverKind.make("claude"),
        cwd: "/repo/project",
      }),
    ).toBe("See [price &#36;5.pdf](<./reports/price%20%245.pdf>) for $x^2$.");
  });

  it.each(["codex", "claude"])(
    "preserves nested Mermaid DSL in whole-message %s clipboard copy",
    (provider) => {
      const diagram = [
        "> 1. ~~~~mermaid",
        ">    graph TD",
        '>      A["\\(x\\) \\[y\\] $\\texttt{a_b}$"] --> B',
        '>      B["\uE200cite\uE202turn1search0\uE201 $& \\path"]',
        ">    ~~~~",
      ].join("\n");
      const text = `${diagram}\n\nHere is math \\(z^2\\) and a citation \uE200cite\uE202turn1search1\uE201.`;
      expect(
        prepareChatMessageMarkdownCopyText(text, {
          provider: ProviderDriverKind.make(provider),
        }),
      ).toBe(
        `${diagram}\n\nHere is math $z^2$ and a citation${provider === "codex" ? "" : " \uE200cite\uE202turn1search1\uE201"}.`,
      );
    },
  );

  it("compares selected visible text with normalized whitespace", () => {
    expect(normalizeClipboardComparisonText("  A\u00a0  B\nC  ")).toBe("A B C");
    expect(isWholeMessageSelection({ selectedText: "A\u00a0B", visibleText: "A B" })).toBe(true);
    expect(isWholeMessageSelection({ selectedText: "A", visibleText: "A B" })).toBe(false);
  });
});

describe("normalizeAroundMermaidFences", () => {
  const normalize = (source: string) =>
    normalizeChatMarkdownMath(normalizeCodexCitationMarkers(source, { mode: "display" }));

  it.each([
    "Ordinary prose, \\(x^2\\), and [file](src/file.ts)",
    "The word mermaid alone does not change **$3.36 per push** or \\(x^2\\).",
    "```text\nmermaid graph LR\n```\n\n\\(x^2\\)",
    "$$\n\\text{mermaid}\n$$",
  ])("preserves the existing normalizer path outside diagrams: %s", (source) => {
    const callback = vi.fn(normalize);
    expect(normalizeAroundMermaidFences(source, callback)).toBe(normalize(source));
    expect(callback).toHaveBeenCalledExactlyOnceWith(source);
  });

  it.each(["```", "~~~", "````", "~~~~"])(
    "preserves nested %s fence bytes, including TeX and citation-looking DSL",
    (marker) => {
      const source = [
        `> 1. ${marker}mermaid`,
        ">    graph TD",
        '>      A["\\(x^2\\) \\[y\\] $\\texttt{a_b}$"] --> B',
        '>      B["\uE200cite\uE202turn3view0\uE201 $& $\' $` \\path"]',
        `>    ${marker}`,
      ].join("\n");
      const text = `Before this formula \\(z^2\\).\n\n${source}\n\nAfter this formula \\(w^2\\).`;
      expect(normalizeAroundMermaidFences(text, normalize)).toBe(
        `Before this formula $z^2$.\n\n${source}\n\nAfter this formula $w^2$.`,
      );
    },
  );

  it("keeps original line endings, indentation, trailing spaces and incomplete source", () => {
    const source =
      '> - ~~~~mermaid  title  \r\n>   graph TD\r\n>     A["\\(literal\\)"] --> B  \r\n>   ~~~';
    expect(normalizeAroundMermaidFences(source, normalize)).toBe(source);
  });

  it("protects incomplete quoted source without preventing normalization after its container", () => {
    const source = '> ```mermaid\n> graph TD\n> A["\\(literal\\)"] --> B';
    const text = `${source}\n\nAfter this formula \\(x^2\\).`;
    expect(normalizeAroundMermaidFences(text, normalize)).toBe(
      `${source}\n\nAfter this formula $x^2$.`,
    );
  });

  it("restores repeated diagrams in source order while normalizing citations only outside them", () => {
    const source = '~~~mermaid\ngraph TD\n  A["\uE200cite\uE202turn3view0\uE201"] --> B\n~~~';
    const text = `${source}\n\nSee \uE200cite\uE202turn3view1\uE201.\n\n${source}`;
    expect(normalizeAroundMermaidFences(text, normalize)).toBe(
      `${source}\n\nSee [1].\n\n${source}`,
    );
  });

  it("preserves surrounding paragraph context instead of normalizing isolated slices", () => {
    const source = "x = y\n```mermaid\ngraph TD\n  A --> B\n```\nz = w";
    expect(normalizeAroundMermaidFences(source, normalize)).toBe(normalize(source));
  });

  it("regenerates an internal placeholder if the source already contains its prefix", () => {
    const source = '~~~mermaid\ngraph TD\n  A["CAFE_MERMAID_LITERAL_1_2_3_4_"] --> B\n~~~';
    const random = vi.spyOn(crypto, "getRandomValues");
    random.mockReturnValueOnce(new Uint32Array([1, 2, 3, 4]));
    try {
      expect(normalizeAroundMermaidFences(source, normalize)).toBe(source);
      expect(random).toHaveBeenCalledTimes(2);
    } finally {
      random.mockRestore();
    }
  });
});
