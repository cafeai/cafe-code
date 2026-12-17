import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import katex from "katex";
import { normalizeChatMarkdownMath, remarkPreserveWindowsPaths } from "./chatMarkdownMath";
import { remarkChatMath } from "./remarkChatMath";

function renderChatMarkdownWithWindowsPaths(markdown: string): string {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: [
          [remarkGfm, { singleTilde: false }],
          remarkChatMath,
          remarkPreserveWindowsPaths,
        ],
        rehypePlugins: [[rehypeKatex, { strict: false, throwOnError: false, trust: false }]],
      },
      normalizeChatMarkdownMath(markdown),
    ),
  );
}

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
    for (const formula of [
      "f:\\mathbb{R} \\to \\mathbb{R}",
      "f:\\mathcal{X} \\to Y",
      "f:\\alpha \\to \\beta",
      "f:\\alpha \\rightarrow \\beta",
      "f:\\alpha \\longrightarrow \\beta",
      "f:\\alpha\\iff\\beta",
      "f:\\tau \\rightarrow \\sigma",
      "f:\\theta \\iff \\phi",
      "f:\\mu \\hookrightarrow \\nu",
      "f:\\mathbb{R}\\hookrightarrow\\mathbb{C}",
      "f:\\mathbb{R}\\xrightarrow{f}\\mathbb{C}",
      "T:\\left(x\\right) = x^2",
      "f:\\alpha\\to\\mathbb{R}",
      "f:\\alpha\\mapsto\\alpha^2",
      "f:\\alpha+\\beta=x^2",
      "f:\\alpha + \\beta = x^2",
      "T:\\alpha=\\beta^2",
      "T:\\alpha = \\beta^2",
      "f:\\operatorname{dom}(T) \\to \\operatorname{ran}(T)",
      "f:\\mathrm{Hom}(A,B) \\to \\mathrm{Hom}(C,D)",
    ]) {
      for (const eol of ["\n", "\r\n"]) {
        expect(normalizeChatMarkdownMath(["Domain notation:", "", formula].join(eol))).toBe(
          ["Domain notation:", "", `$$\n${formula}\n$$`].join(eol),
        );
      }
    }
  });

  it("does not turn standalone Windows paths into display math across LF or CRLF", () => {
    for (const eol of ["\n", "\r\n"]) {
      for (const pathLine of [
        "C:\\repo\\a_b.txt",
        "C:\\repo\\alpha\\src",
        "C:\\log\\alpha_1",
        "C:\\log\\max",
        "C:\\alpha\\beta",
        "C:\\New Folder\\to\\file",
        "C:\\Temp{1}\\alpha",
        "x\\[id\\]\\file.ts",
        "C:\\tmp\\(test\\)",
        "C:\\My Documents\\(test\\)",
        "C:\\my docs\\(test\\)\\index.ts",
        "C:/repo/a_b.txt",
        "\\\\server\\share\\a_b.txt",
        "\\\\server\\share\\alpha",
        "\\\\files\\Team Docs\\alpha",
        "\\\\files\\Team Docs\\(test\\)\\a_b.txt",
        "\\\\fs\\团队\\a_b.txt",
        ".\\src\\a_b.ts",
        "..\\repo\\alpha",
        "src\\alpha",
        "src\\a_b",
        "src\\alpha\\",
        "src\\a_b\\",
        "src\\团队\\alpha",
        "src\\(test\\)\\index.ts",
        "src\\assets\\[id\\]\\file.txt",
        "apps\\web\\src\\a_b.ts",
      ]) {
        const markdown = ["Saved file:", "", pathLine].join(eol);
        expect(normalizeChatMarkdownMath(markdown)).toBe(markdown);
      }
    }
    expect(normalizeChatMarkdownMath("Saved C:\\tmp\\(test\\) and computed \\(x + 1\\).")).toBe(
      "Saved C:\\tmp\\(test\\) and computed $x + 1$.",
    );
    expect(
      normalizeChatMarkdownMath('Saved "C:\\My Documents\\(test\\)" and computed \\(x + 1\\).'),
    ).toBe('Saved "C:\\My Documents\\(test\\)" and computed $x + 1$.');
    expect(
      normalizeChatMarkdownMath("Saved src\\(test\\)\\index.ts and computed \\(x + 1\\)."),
    ).toBe("Saved src\\(test\\)\\index.ts and computed $x + 1$.");
    // Path-first lines with adjacent inline/display math must still normalize the math.
    expect(normalizeChatMarkdownMath("C:\\tmp\\(test\\) \\(x + 1\\)")).toBe(
      "C:\\tmp\\(test\\) $x + 1$",
    );
    expect(normalizeChatMarkdownMath("C:\\src\\file.ts and computed \\(x + 1\\).")).toBe(
      "C:\\src\\file.ts and computed $x + 1$.",
    );
    expect(
      normalizeChatMarkdownMath('"C:\\My Documents\\(test\\)" and computed \\(x + 1\\).'),
    ).toBe('"C:\\My Documents\\(test\\)" and computed $x + 1$.');
    expect(normalizeChatMarkdownMath("\\\\server\\share\\a.txt \\(x + 1\\)")).toBe(
      "\\\\server\\share\\a.txt $x + 1$",
    );
    expect(normalizeChatMarkdownMath("C:\\src\\app.ts \\[x+1\\]")).toBe(
      "C:\\src\\app.ts \n\n$$\nx+1\n$$",
    );
    for (const eol of ["\n", "\r\n"]) {
      expect(normalizeChatMarkdownMath(["C:\\src\\app.ts (\\(x + 1\\))"].join(eol))).toBe(
        ["C:\\src\\app.ts ($x + 1$)"].join(eol),
      );
      expect(
        normalizeChatMarkdownMath(["Saved:", "", "C:\\src\\app.ts (\\(x + 1\\))"].join(eol)),
      ).toBe(["Saved:", "", "C:\\src\\app.ts ($x + 1$)"].join(eol));
      expect(normalizeChatMarkdownMath(["C:\\src\\app.ts [\\(x + 1\\)]"].join(eol))).toBe(
        ["C:\\src\\app.ts [$x + 1$]"].join(eol),
      );
      expect(normalizeChatMarkdownMath(["C:\\src\\app.ts **\\(x + 1\\)**"].join(eol))).toBe(
        ["C:\\src\\app.ts **$x + 1$**"].join(eol),
      );
      expect(normalizeChatMarkdownMath(["C:\\src\\app.ts *\\(x + 1\\)*"].join(eol))).toBe(
        ["C:\\src\\app.ts *$x + 1$*"].join(eol),
      );
    }
    // One-character relative directory names with positive filesystem structure stay literal.
    expect(normalizeChatMarkdownMath("Saved x\\(test\\)\\file.ts and computed \\(x + 1\\).")).toBe(
      "Saved x\\(test\\)\\file.ts and computed $x + 1$.",
    );

    // End-to-end rendered Markdown must preserve literal Windows backslashes
    // (including UNC roots and escaped path punctuation) while rendering adjacent math.
    expect(renderChatMarkdownWithWindowsPaths("C:\\tmp\\(test\\)")).toBe(
      "<p>C:\\tmp\\(test\\)</p>",
    );
    expect(renderChatMarkdownWithWindowsPaths("C:\\work\\src\\[id\\]\\file.ts")).toBe(
      "<p>C:\\work\\src\\[id\\]\\file.ts</p>",
    );
    expect(renderChatMarkdownWithWindowsPaths("\\\\files\\Team Docs\\alpha")).toBe(
      "<p>\\\\files\\Team Docs\\alpha</p>",
    );
    const emphasizedHtml = renderChatMarkdownWithWindowsPaths("C:\\src\\app.ts **\\(x + 1\\)**");
    expect(emphasizedHtml).toContain("C:\\src\\app.ts <strong>");
    expect(emphasizedHtml).toContain('class="katex"');
    const oneCharDirHtml = renderChatMarkdownWithWindowsPaths(
      "Saved x\\(test\\)\\file.ts and computed \\(x + 1\\).",
    );
    expect(oneCharDirHtml).toContain("Saved x\\(test\\)\\file.ts and computed ");
    expect((oneCharDirHtml.match(/class="katex"/g) ?? []).length).toBe(1);
    const operatorFormulaHtml = renderChatMarkdownWithWindowsPaths(
      "Domain:\n\nf:\\operatorname{dom}(T) \\to \\operatorname{ran}(T)",
    );
    expect((operatorFormulaHtml.match(/class="katex"/g) ?? []).length).toBe(1);
    expect(renderChatMarkdownWithWindowsPaths("Saved file:\n\nC:\\log\\alpha_1")).not.toContain(
      'class="katex"',
    );
    // L-02: literal directory/suffix text containing KaTeX class names must not
    // be promoted to display math via echoed MathML <annotation> source text.
    for (const eol of ["\n", "\r\n"]) {
      for (const literalPath of [
        "C:\\log\\alpha (data)",
        "C:\\log\\alpha (sqrt)",
        "C:\\log\\alpha (mrel)",
        "C:\\log\\alpha (mfrac)",
        "C:\\log\\alpha-2026.properties",
        "C:\\log\\alpha-2026.txt:12",
        "C:\\log\\alpha-2026.txt:12:3",
        "C:\\log\\alpha-2026.txt.",
        "C:\\log\\alpha-2026.7z",
        "C:\\log\\alpha-2026 (1).zip",
        "C:\\log\\alpha-2026 (1).7z",
        "C:\\log\\alpha+2026.7z",
        "C:\\log\\alpha-2026-01-01.zip",
        "C:\\log\\alpha-2026-01-01.7z",
        "C:\\log\\alpha-2026-01-01.001",
        "C:\\log\\alpha-2026-12-17.7z",
        "C:\\log\\alpha-v2.7z",
        "C:\\log\\alpha-2026.001",
        "C:\\log\\alpha-2026.cpp(12,3)",
        "C:\\log\\alpha-2026.cpp(12, 3)",
        "C:\\log\\alpha-2026.cpp(12,  3)",
        "C:\\log\\alpha-2026.cpp(12,\t3)",
        "C:\\in\\alpha-2026.zip",
        "C:\\in\\alpha-2026-12-17.7z",
        "C:\\in\\alpha-2026.7z",
        "C:\\in\\alpha-2026.7z:12",
        "C:\\in\\alpha-2026.7z:12:3",
        "C:\\in\\alpha-2026.7z:12:3.",
        "C:\\in\\alpha-2026.7z(12, 3)",
        "C:\\in\\alpha-2026.7z(12,  3)",
        "C:\\in\\alpha-2026.7z(12,\t3)",
        "C:\\in\\alpha-2026.001",
        "C:\\in\\alpha-2026.001:12",
        "C:\\in\\alpha-2026.001:12:3",
        "C:\\in\\alpha-2026.001:12:3.",
        "C:\\in\\alpha-2026.001(12,  3)",
        "C:\\log\\alpha-2026.7z:12:3",
        "C:\\log\\alpha-2026.001:12",
        "C:\\log\\alpha-2026.001:12:3",
        "C:\\log\\alpha-2026.001:12:3.",
        "C:\\in\\alpha",
        "C:\\in.7z",
        "C:\\to\\alpha-2026.7z",
        "C:\\to\\alpha-2026.001",
        "C:\\times\\alpha-2026.7z",
        "C:\\log\\times\\alpha-2026.7z",
        "C:\\log\\in\\alpha-2026.7z",
        "C:\\alpha\\in",
      ]) {
        const markdown = ["Saved file:", "", literalPath].join(eol);
        expect(normalizeChatMarkdownMath(markdown)).toBe(markdown);
        const html = renderChatMarkdownWithWindowsPaths(markdown);
        expect(html).not.toContain('class="katex"');
        expect(html).toContain(`<p>${literalPath}</p>`);
      }

      // L-03.1 & L-02: compact TeX expressions with single-character stems, TeX
      // spacing, or compact decimal constants must render as math rather than
      // being masked as relative paths or three-digit archive filenames.
      for (const compactMath of [
        "x\\to\\infty",
        "x\\in\\mathbb{R}",
        "t\\,\\alpha",
        "f:\\alpha\\mapsto3.14",
        "f:\\alpha\\mapsto3.141",
        "f:\\alpha\\mapsto 3.141",
        "f:\\alpha\\mapsto\\alpha+1.01",
        "f:\\alpha\\mapsto\\alpha+1.001",
        "f:\\alpha\\mapsto\\alpha + 1.001",
        "f:\\alpha\\mapsto\\alpha-1.001",
        "f:\\alpha\\mapsto\\alpha,1.001",
        "f:\\alpha\\mapsto\\alpha+.001",
        "f:\\alpha\\mapsto.001",
        "T:\\alpha=\\beta-1.01",
        "T:\\alpha=\\beta-1.001",
        "T:\\alpha=\\beta - 1.001",
        "T:\\alpha=\\beta-0.001",
        "T:\\alpha=\\beta-.001",
        "T:\\alpha=(\\beta-1.001)",
        "T:\\alpha=\\left(\\beta-1.001\\right)",
        "T:\\alpha=\\left(\\beta-.001\\right)",
        "T:\\alpha\\cdot3.14",
        "T:\\alpha\\cdot3.141",
        "T:\\alpha\\times3.141",
        "T:\\alpha\\div3.141",
        "T:\\alpha\\cdot\\left(\\beta-1.001\\right)",
        "T:\\alpha-3.14\\left(x+1\\right)^2",
        "T:\\alpha-3.141\\left(x+1\\right)^2",
        "T:\\alpha-3.14159\\left(x+1\\right)^2",
        "T:\\alpha-3.14\\sin(x)",
        "T:\\alpha-3.141\\sin(x)",
        "T:\\alpha-3.14\\mathrm{m}",
        "T:\\alpha-3.141\\mathrm{m}",
        "T:\\alpha-3.141\\pi",
        "T:\\alpha-3.141(x+1)^2",
        "T:\\alpha-3.141(x+1)",
        "T:\\alpha-3.141^2",
        "T:\\alpha-.001\\left(x+1\\right)^2",
        "T:\\alpha-.001\\sin(x)",
        "T:\\alpha-.001\\mathrm{m}",
        "f:\\alpha\\mapsto(\\beta-1.001)^2",
        "f:\\alpha\\mapsto\\left(\\beta-1.01\\right)^2",
        "f:\\alpha\\mapsto\\left(\\beta-1.001\\right)^2",
        "f:\\alpha\\rightarrow\\beta-1.001",
        "f:\\alpha\\longrightarrow\\beta-1.001",
        "f:\\alpha\\hookrightarrow\\beta-1.001",
        "x\\to3.14",
        "x\\to3.141",
        "x\\to.001",
        "x\\to3.14x",
        "x\\cdot3.14",
        "x\\cdot3.141",
        "x\\cdot 3.141",
        "x\\cdot.141",
        "x\\cdot-3.141",
        "x\\times3.141",
        "x\\times-3.141",
        "x\\div3.141",
        "x\\pm3.141",
        "x\\oplus3.141",
      ]) {
        const markdown = ["Limit:", "", compactMath].join(eol);
        const html = renderChatMarkdownWithWindowsPaths(markdown);
        expect((html.match(/class="katex"/g) ?? []).length, compactMath).toBe(1);
      }
    }
  });

  it("preserves Windows path escapes across emphasis, source locations, links, and nested containers across LF or CRLF", () => {
    for (const eol of ["\n", "\r\n"]) {
      // L-03.2: emphasized Windows paths (including single-component relative
      // filenames, dotfiles, numeric extensions, punctuation, and brace-bearing paths)
      // stay literal while adjacent math renders.
      const emphasizedPath = ["Saved **C:\\tmp\\(test\\)** and computed \\(x + 1\\)."].join(eol);
      expect(normalizeChatMarkdownMath(emphasizedPath)).toBe(
        "Saved **C:\\tmp\\(test\\)** and computed $x + 1$.",
      );
      const emphasizedPathHtml = renderChatMarkdownWithWindowsPaths(emphasizedPath);
      expect(emphasizedPathHtml).toContain("<strong>C:\\tmp\\(test\\)</strong>");
      expect((emphasizedPathHtml.match(/class="katex"/g) ?? []).length).toBe(1);

      const underscoredPathHtml = renderChatMarkdownWithWindowsPaths(
        ["Saved __C:\\tmp\\(test\\)__ and computed \\(x + 1\\)."].join(eol),
      );
      expect(underscoredPathHtml).toContain("<strong>C:\\tmp\\(test\\)</strong>");
      expect((underscoredPathHtml.match(/class="katex"/g) ?? []).length).toBe(1);

      expect(
        renderChatMarkdownWithWindowsPaths(
          ["Saved **src\\_index.ts** and [doc](../readme.md)."].join(eol),
        ),
      ).toBe('<p>Saved <strong>src\\_index.ts</strong> and <a href="../readme.md">doc</a>.</p>');
      expect(
        renderChatMarkdownWithWindowsPaths(
          ["Saved **src\\.gitignore** and [doc](../readme.md)."].join(eol),
        ),
      ).toBe('<p>Saved <strong>src\\.gitignore</strong> and <a href="../readme.md">doc</a>.</p>');
      expect(renderChatMarkdownWithWindowsPaths(["**src\\.env**"].join(eol))).toBe(
        "<p><strong>src\\.env</strong></p>",
      );
      expect(renderChatMarkdownWithWindowsPaths(["x\\.env"].join(eol))).toBe("<p>x\\.env</p>");
      expect(renderChatMarkdownWithWindowsPaths(["**src\\_archive.7z**"].join(eol))).toBe(
        "<p><strong>src\\_archive.7z</strong></p>",
      );
      expect(renderChatMarkdownWithWindowsPaths(["**src\\_archive.001**"].join(eol))).toBe(
        "<p><strong>src\\_archive.001</strong></p>",
      );
      expect(renderChatMarkdownWithWindowsPaths(["x\\_test.ts"].join(eol))).toBe(
        "<p>x\\_test.ts</p>",
      );
      expect(renderChatMarkdownWithWindowsPaths(["**src\\_test.ts**"].join(eol))).toBe(
        "<p><strong>src\\_test.ts</strong></p>",
      );
      const inlineRelUnderscoreHtml = renderChatMarkdownWithWindowsPaths(
        ["Saved src\\_test.ts and computed \\(1+2\\)."].join(eol),
      );
      expect(inlineRelUnderscoreHtml).toContain("Saved src\\_test.ts and computed ");
      expect((inlineRelUnderscoreHtml.match(/class="katex"/g) ?? []).length).toBe(1);
      expect(renderChatMarkdownWithWindowsPaths(["src\\!important\\index.ts"].join(eol))).toBe(
        "<p>src\\!important\\index.ts</p>",
      );
      expect(
        renderChatMarkdownWithWindowsPaths(
          ['Saved "src\\_my file.ts" and [doc](../readme.md).'].join(eol),
        ),
      ).toBe('<p>Saved &quot;src\\_my file.ts&quot; and <a href="../readme.md">doc</a>.</p>');
      expect(
        renderChatMarkdownWithWindowsPaths(
          ["Saved **src\\_my file.ts** and [doc](../readme.md)."].join(eol),
        ),
      ).toBe('<p>Saved <strong>src\\_my file.ts</strong> and <a href="../readme.md">doc</a>.</p>');
      expect(
        renderChatMarkdownWithWindowsPaths(
          ["Saved _src\\_my cool file.ts_ and 'src\\_my_file.ts'."].join(eol),
        ),
      ).toBe("<p>Saved <em>src\\_my cool file.ts</em> and &#x27;src\\_my_file.ts&#x27;.</p>");
      expect(
        renderChatMarkdownWithWindowsPaths(
          ["Saved src\\_my file.ts and [doc](../readme.md)."].join(eol),
        ),
      ).toBe('<p>Saved src\\_my file.ts and <a href="../readme.md">doc</a>.</p>');
      expect(
        renderChatMarkdownWithWindowsPaths(
          ["Saved src\\_my long report.ts and [doc](../readme.md)."].join(eol),
        ),
      ).toBe('<p>Saved src\\_my long report.ts and <a href="../readme.md">doc</a>.</p>');
      expect(renderChatMarkdownWithWindowsPaths(['Saved "src\\_archive (1).7z".'].join(eol))).toBe(
        "<p>Saved &quot;src\\_archive (1).7z&quot;.</p>",
      );
      expect(
        renderChatMarkdownWithWindowsPaths(["Saved **src\\_archive (1).7z**."].join(eol)),
      ).toBe("<p>Saved <strong>src\\_archive (1).7z</strong>.</p>");
      expect(renderChatMarkdownWithWindowsPaths(["Saved src\\_archive (1).7z."].join(eol))).toBe(
        "<p>Saved src\\_archive (1).7z.</p>",
      );
      expect(
        renderChatMarkdownWithWindowsPaths(["Saved src\\_archive-2026-12-17.7z."].join(eol)),
      ).toBe("<p>Saved src\\_archive-2026-12-17.7z.</p>");
      expect(
        renderChatMarkdownWithWindowsPaths(['Saved "src\\_archive-2026-12-17.7z".'].join(eol)),
      ).toBe("<p>Saved &quot;src\\_archive-2026-12-17.7z&quot;.</p>");
      expect(
        renderChatMarkdownWithWindowsPaths(["Saved **src\\_archive-2026-12-17.7z**."].join(eol)),
      ).toBe("<p>Saved <strong>src\\_archive-2026-12-17.7z</strong>.</p>");
      for (const relativeFilename of [
        "src\\_file.cpp",
        "src\\_my long report.ts",
        "src\\_my-new file.cpp",
        "src\\_my  long report.ts",
        "my-app\\_my long report.ts",
        "my-app\\_my-new  long-report.cpp",
      ]) {
        for (const locationSuffix of [
          "",
          "(12,3)",
          "(12, 3)",
          "(12,  3)",
          "(12,\t3)",
          "(12, \t3)",
        ]) {
          const fullToken = `${relativeFilename}${locationSuffix}`;
          expect(
            renderChatMarkdownWithWindowsPaths(
              [`Saved ${fullToken} and [doc](../readme.md).`].join(eol),
            ),
            `link ${JSON.stringify(fullToken)}`,
          ).toBe(`<p>Saved ${fullToken} and <a href="../readme.md">doc</a>.</p>`);
          const withMathHtml = renderChatMarkdownWithWindowsPaths(
            [`Saved ${fullToken} and computed \\(1+2\\).`].join(eol),
          );
          expect(withMathHtml, `math text ${JSON.stringify(fullToken)}`).toContain(
            `Saved ${fullToken} and computed `,
          );
          expect(
            (withMathHtml.match(/class="katex"/g) ?? []).length,
            `math katex ${JSON.stringify(fullToken)}`,
          ).toBe(1);
        }
      }
      for (const locationSuffix of ["(12,3)", "(12, 3)", "(12,  3)", "(12,\t3)", "(12, \t3)"]) {
        expect(
          renderChatMarkdownWithWindowsPaths(
            [`Saved **src\\_file.cpp${locationSuffix}**.`].join(eol),
          ),
          `emphasized location ${JSON.stringify(locationSuffix)}`,
        ).toBe(`<p>Saved <strong>src\\_file.cpp${locationSuffix}</strong>.</p>`);
      }
      expect(
        renderChatMarkdownWithWindowsPaths(
          ["Saved src\\_my long report.ts(10, 4) and [doc](../readme.md)."].join(eol),
        ),
      ).toBe('<p>Saved src\\_my long report.ts(10, 4) and <a href="../readme.md">doc</a>.</p>');
      const oneCharNumericArchiveHtml = renderChatMarkdownWithWindowsPaths(
        ["Saved x\\_2026.7z and computed \\(1+2\\)."].join(eol),
      );
      expect(oneCharNumericArchiveHtml).toContain("Saved x\\_2026.7z and computed ");
      expect((oneCharNumericArchiveHtml.match(/class="katex"/g) ?? []).length).toBe(1);
      const oneCharBangHtml = renderChatMarkdownWithWindowsPaths(
        ["Saved x\\!important\\index.ts and computed \\(1+2\\)."].join(eol),
      );
      expect(oneCharBangHtml).toContain("Saved x\\!important\\index.ts and computed ");
      expect((oneCharBangHtml.match(/class="katex"/g) ?? []).length).toBe(1);
      for (const bracePath of [
        "Saved src\\{project}\\(test\\)\\file.ts and computed \\(x + 1\\).",
        "Saved x\\{project}\\(test\\)\\file.ts and computed \\(x + 1\\).",
      ]) {
        const bracePathHtml = renderChatMarkdownWithWindowsPaths([bracePath].join(eol));
        const literalSegment = bracePath.slice("Saved ".length, bracePath.indexOf(" and "));
        expect(bracePathHtml, bracePath).toContain(`Saved ${literalSegment} and computed `);
        expect((bracePathHtml.match(/class="katex"/g) ?? []).length, bracePath).toBe(1);
      }

      // L-03.3: Windows drive and UNC paths adjacent to Markdown links—including
      // across LF/CRLF soft breaks, blockquotes, and list continuations—retain all backslashes.
      const driveLinkHtml = renderChatMarkdownWithWindowsPaths(
        ["C:\\tmp\\(test\\) and [doc](../readme.md)"].join(eol),
      );
      expect(driveLinkHtml).toBe('<p>C:\\tmp\\(test\\) and <a href="../readme.md">doc</a></p>');
      const uncLinkHtml = renderChatMarkdownWithWindowsPaths(
        ["\\\\files\\Team Docs\\alpha and [doc](../readme.md)"].join(eol),
      );
      expect(uncLinkHtml).toBe(
        '<p>\\\\files\\Team Docs\\alpha and <a href="../readme.md">doc</a></p>',
      );
      for (const softBreakPath of [
        "C:\\tmp\\(test\\)",
        "\\\\host\\share\\_file.ts",
        "C:\\work\\src\\_index.ts",
      ]) {
        const softBreakHtml = renderChatMarkdownWithWindowsPaths(
          [softBreakPath, "See [doc](../readme.md)."].join(eol),
        );
        expect(softBreakHtml, `${softBreakPath}:${JSON.stringify(eol)}`).toContain(softBreakPath);
        expect(softBreakHtml, `${softBreakPath}:${JSON.stringify(eol)}`).toContain(
          '<a href="../readme.md">doc</a>',
        );
      }
      const blockquoteHtml = renderChatMarkdownWithWindowsPaths(
        ["> Start", "> C:\\tmp\\(test\\)", "> See [doc](../readme.md)"].join(eol),
      );
      expect(blockquoteHtml).toContain("<blockquote>");
      expect(blockquoteHtml).toContain("C:\\tmp\\(test\\)");
      expect(blockquoteHtml).toContain('<a href="../readme.md">doc</a>');
      const listContinuationHtml = renderChatMarkdownWithWindowsPaths(
        ["- Start", "  C:\\tmp\\(test\\)", "  See [doc](../readme.md)"].join(eol),
      );
      expect(listContinuationHtml).toContain("<li>");
      expect(listContinuationHtml).toContain("C:\\tmp\\(test\\)");
      expect(listContinuationHtml).toContain('<a href="../readme.md">doc</a>');
      for (const nestedContainerLines of [
        ["1. > Start", "   > C:\\tmp\\(test\\)", "   > See [doc](../readme.md)"],
        ["10. > Start", "    > C:\\tmp\\(test\\)", "    > See [doc](../readme.md)"],
        ["- item", "  - > Start", "    > C:\\tmp\\(test\\)", "    > See [doc](../readme.md)"],
        ["> 10. > Start", ">     > C:\\tmp\\(test\\)", ">     > See [doc](../readme.md)"],
        ["> > Start", "> > C:\\tmp\\(test\\)", "> > See [doc](../readme.md)"],
      ]) {
        const nestedHtml = renderChatMarkdownWithWindowsPaths(nestedContainerLines.join(eol));
        expect(nestedHtml, nestedContainerLines.join(" | ")).toContain("C:\\tmp\\(test\\)");
        expect(nestedHtml, nestedContainerLines.join(" | ")).toContain(
          '<a href="../readme.md">doc</a>',
        );
      }

      // L-03.4: HTML character entities alongside or inside Windows paths decode
      // normally instead of double-encoding `&amp;amp;`.
      const entityBesidePathHtml = renderChatMarkdownWithWindowsPaths(
        ["C:\\tmp\\(test\\) &amp; stuff"].join(eol),
      );
      expect(entityBesidePathHtml).toBe("<p>C:\\tmp\\(test\\) &amp; stuff</p>");
      const entityInsidePathHtml = renderChatMarkdownWithWindowsPaths(
        ["C:\\tmp\\R&amp;D\\(test\\)"].join(eol),
      );
      expect(entityInsidePathHtml).toBe("<p>C:\\tmp\\R&amp;D\\(test\\)</p>");
    }
    // Unquoted path before a later quoted path must retain protection regardless of order.
    expect(
      normalizeChatMarkdownMath(
        'Saved C:\\tmp\\(test\\) then "C:\\other\\file.ts" and computed \\(x + 1\\).',
      ),
    ).toBe('Saved C:\\tmp\\(test\\) then "C:\\other\\file.ts" and computed $x + 1$.');
    expect(
      normalizeChatMarkdownMath(
        'Please open src\\(one\\)\\file.ts and "C:\\other\\(two\\)\\file.ts".',
      ),
    ).toBe('Please open src\\(one\\)\\file.ts and "C:\\other\\(two\\)\\file.ts".');
    expect(
      normalizeChatMarkdownMath("Define f:\\tau \\rightarrow \\sigma and check \\(x + 1\\)."),
    ).toBe("Define f:\\tau \\rightarrow \\sigma and check $x + 1$.");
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

describe("Markdown code preservation during math normalization (S24-003)", () => {
  it.each(["~~~", "```", "~~~~", "````"])(
    "preserves blank-line-separated assignments inside %s Python fences while normalizing surrounding prose math",
    (marker) => {
      const fence = [`${marker}python`, "x = 1", "", "a = b + c", "", "y = 2", marker].join("\n");
      const markdown = ["\\sum_{i=1}^n i = \\frac{n(n+1)}{2}", "", fence, "", "E = mc^2"].join(
        "\n",
      );

      expect(normalizeChatMarkdownMath(fence)).toBe(fence);
      expect(normalizeChatMarkdownMath(markdown)).toBe(
        [
          "$$",
          "\\sum_{i=1}^n i = \\frac{n(n+1)}{2}",
          "$$",
          "",
          fence,
          "",
          "$$",
          "E = mc^2",
          "$$",
        ].join("\n"),
      );
    },
  );

  it("preserves nested fences, unterminated fences, and non-renderable latex fences with blank-line equations", () => {
    const nested = [
      "````markdown",
      "```math",
      "E = mc^2",
      "```",
      "",
      "a = b + c",
      "",
      "```python",
      "y = 2",
      "```",
      "````",
    ].join("\n");
    const streamingTilde = ["~~~python", "x = 1", "", "a = b + c"].join("\n");
    const mixedLatex = [
      "```latex",
      "Let $A$ be an additive group.",
      "",
      "a = b + c",
      "",
      "\\begin{proposition}",
      "Every element satisfies $x + 0 = x$.",
      "\\end{proposition}",
      "```",
    ].join("\n");
    const adjacentFence = "x = y\n```mermaid\ngraph TD\n  A --> B\n```\nz = w";

    expect(normalizeChatMarkdownMath(nested)).toBe(nested);
    expect(normalizeChatMarkdownMath(streamingTilde)).toBe(streamingTilde);
    expect(normalizeChatMarkdownMath(mixedLatex)).toBe(mixedLatex);
    expect(normalizeChatMarkdownMath(adjacentFence)).toBe(adjacentFence);
  });

  it("preserves fenced code across container indentation, blockquotes, mismatched closing indent, and CRLF", () => {
    const orderedListFence = [
      "10. Example:",
      "",
      "    ```python",
      "    x = 1",
      "",
      "    a = b + c",
      "",
      "    \\[",
      "    y = 2",
      "    \\]",
      "    $$z = 3$$",
      "    $\\texttt{list_code_id}$",
      "    ```",
      "",
      "    Compute \\(u + 1\\) and $\\texttt{prose_id}$.",
    ].join("\n");
    expect(normalizeChatMarkdownMath(orderedListFence)).toBe(
      [
        "10. Example:",
        "",
        "    ```python",
        "    x = 1",
        "",
        "    a = b + c",
        "",
        "    \\[",
        "    y = 2",
        "    \\]",
        "    $$z = 3$$",
        "    $\\texttt{list_code_id}$",
        "    ```",
        "",
        "    Compute $u + 1$ and $\\texttt{prose\\_id}$.",
      ].join("\n"),
    );

    const sameLineListFence = [
      "- ~~~python",
      "  x = 1",
      "",
      "  a = b + c",
      "",
      "  y = 2",
      "  ~~~",
    ].join("\n");
    expect(normalizeChatMarkdownMath(sameLineListFence)).toBe(sameLineListFence);

    const quotedFence = [
      "> ~~~python",
      "> x = 1",
      ">",
      "> a = b + c",
      "> \\(z\\)",
      "> $\\texttt{quoted_id}$",
      "> ~~~",
      "",
      "After quote: \\(w + 1\\).",
    ].join("\n");
    expect(normalizeChatMarkdownMath(quotedFence)).toBe(
      [
        "> ~~~python",
        "> x = 1",
        ">",
        "> a = b + c",
        "> \\(z\\)",
        "> $\\texttt{quoted_id}$",
        "> ~~~",
        "",
        "After quote: $w + 1$.",
      ].join("\n"),
    );

    const unclosedQuotedFence = [
      "> ~~~python",
      "> x = 1",
      ">",
      "> a = b + c",
      "",
      "After unclosed quote: \\(w + 1\\).",
    ].join("\n");
    expect(normalizeChatMarkdownMath(unclosedQuotedFence)).toBe(
      ["> ~~~python", "> x = 1", ">", "> a = b + c", "", "After unclosed quote: $w + 1$."].join(
        "\n",
      ),
    );

    const mismatchedIndentFence = [
      " ~~~python",
      "x = 1",
      "",
      "a = b + c",
      "~~~",
      "",
      "Compute \\(y + 1\\).",
    ].join("\n");
    expect(normalizeChatMarkdownMath(mismatchedIndentFence)).toBe(
      [" ~~~python", "x = 1", "", "a = b + c", "~~~", "", "Compute $y + 1$."].join("\n"),
    );

    const crlfFence = [
      "~~~python",
      "x = 1",
      "",
      "a = b + c",
      "\\(literal\\)",
      "$\\texttt{crlf_code_id}$",
      "~~~",
      "",
      "Compute \\(y + 1\\) and $\\texttt{crlf_prose_id}$.",
    ].join("\r\n");
    expect(normalizeChatMarkdownMath(crlfFence)).toBe(
      [
        "~~~python",
        "x = 1",
        "",
        "a = b + c",
        "\\(literal\\)",
        "$\\texttt{crlf_code_id}$",
        "~~~",
        "",
        "Compute $y + 1$ and $\\texttt{crlf\\_prose\\_id}$.",
      ].join("\r\n"),
    );
  });

  it("protects indented code blocks while keeping non-code indented prose and display math active", () => {
    const indentedCode = [
      "Indented code example:",
      "",
      "    x = 1",
      "",
      "    a = b + c",
      "",
      "    \\(x + 1\\)",
      "    \\[y = 2\\]",
      "    $$z = 3$$",
      "    $\\texttt{indented_code_id}$",
      "    ```math",
      "    E = mc^2",
      "    ```",
    ].join("\n");
    expect(normalizeChatMarkdownMath(indentedCode)).toBe(indentedCode);

    const tabIndentedCode = ["\tx = 1", "", "\ta = b + c", "\t\\(x + 1\\)"].join("\n");
    expect(normalizeChatMarkdownMath(tabIndentedCode)).toBe(tabIndentedCode);

    const quotedIndentedCode = [">     x = 1", ">", ">     \\(y + 1\\)"].join("\n");
    expect(normalizeChatMarkdownMath(quotedIndentedCode)).toBe(quotedIndentedCode);

    // CommonMark indented code cannot interrupt a paragraph.
    expect(normalizeChatMarkdownMath("Compute\n    \\(x + 1\\)")).toBe("Compute\n    $x + 1$");

    // 4 spaces inside a `10. ` list item is item content, not indented code.
    expect(
      normalizeChatMarkdownMath(["10. Formula:", "", "    \\[", "    x = 1", "    \\]"].join("\n")),
    ).toBe(["10. Formula:", "", "    $$", "    x = 1", "    $$"].join("\n"));

    // Indented lines inside a closed display math block still receive texttt repair
    // and never gain nested display delimiters.
    expect(
      normalizeChatMarkdownMath(
        ["$$", "    \\texttt{first_id}", "", "    \\texttt{second_id}", "$$"].join("\n"),
      ),
    ).toBe(["$$", "    \\texttt{first\\_id}", "", "    \\texttt{second\\_id}", "$$"].join("\n"));
  });

  it("protects single-line, multi-backtick, multi-line, and table inline code spans", () => {
    expect(
      normalizeChatMarkdownMath(
        "Literal `\\(x + 1\\)`, `\\[y = 2\\]`, `$$z = 3$$`, and `$\\texttt{code_id}$`; prose \\(w + 4\\) and $\\texttt{math_id}$.",
      ),
    ).toBe(
      "Literal `\\(x + 1\\)`, `\\[y = 2\\]`, `$$z = 3$$`, and `$\\texttt{code_id}$`; prose $w + 4$ and $\\texttt{math\\_id}$.",
    );

    // Line-start triple-backtick inline code spans have backticks on the line, so
    // CommonMark treats them as code spans rather than unclosed code fences.
    expect(
      normalizeChatMarkdownMath(
        [
          "`` `\\(inner\\)` `` and ```\\(triple\\)```",
          "",
          "```\\(line_start\\)```",
          "",
          "Solve \\(y + 1\\).",
        ].join("\n"),
      ),
    ).toBe(
      [
        "`` `\\(inner\\)` `` and ```\\(triple\\)```",
        "",
        "```\\(line_start\\)```",
        "",
        "Solve $y + 1$.",
      ].join("\n"),
    );

    const multilineCodeSpan = [
      "See `first line",
      "\\(x + 1\\)",
      "\\[",
      "y = 2",
      "\\]",
      "$$z = 3",
      "w = 4$$",
      "| $$t = 5$$ |",
      "$\\texttt{multiline_code_id}$",
      "last line` and prose \\(u + 1\\).",
    ].join("\n");
    expect(normalizeChatMarkdownMath(multilineCodeSpan)).toBe(
      [
        "See `first line",
        "\\(x + 1\\)",
        "\\[",
        "y = 2",
        "\\]",
        "$$z = 3",
        "w = 4$$",
        "| $$t = 5$$ |",
        "$\\texttt{multiline_code_id}$",
        "last line` and prose $u + 1$.",
      ].join("\n"),
    );

    const quotedMultilineCodeSpan = [
      "> See `first",
      "> \\(x + 1\\)",
      "> last` and \\(y + 2\\).",
    ].join("\n");
    expect(normalizeChatMarkdownMath(quotedMultilineCodeSpan)).toBe(
      ["> See `first", "> \\(x + 1\\)", "> last` and $y + 2$."].join("\n"),
    );

    const tableWithCodeAndMath = [
      "| Kind | Literal | Rendered |",
      "|---|---|---|",
      "| Dollars | `$$x = 1$$` | $$x = 1$$ |",
      "| Slash | `\\[y = 2\\]` | \\[y = 2\\] |",
      "| Inline | `\\(z = 3\\)` | \\(z = 3\\) |",
      "| Texttt | `$\\texttt{code_id}$` | $$\\texttt{table_id}$$ |",
    ].join("\n");
    expect(normalizeChatMarkdownMath(tableWithCodeAndMath)).toBe(
      [
        "| Kind | Literal | Rendered |",
        "|---|---|---|",
        "| Dollars | `$$x = 1$$` | $x = 1$ |",
        "| Slash | `\\[y = 2\\]` | $y = 2$ |",
        "| Inline | `\\(z = 3\\)` | $z = 3$ |",
        "| Texttt | `$\\texttt{code_id}$` | $\\texttt{table\\_id}$ |",
      ].join("\n"),
    );

    // Pipes solely inside inline code spans do not convert prose display math.
    expect(normalizeChatMarkdownMath("Run `a | b` then $$x = 1$$.")).toBe(
      "Run `a | b` then $$x = 1$$.",
    );
  });

  it("prevents unclosed delimiters from crossing code spans or fences while keeping non-code backticks active", () => {
    expect(normalizeChatMarkdownMath("Use \\( before `code` and \\) after.")).toBe(
      "Use \\( before `code` and \\) after.",
    );
    expect(normalizeChatMarkdownMath("Use \\( before `code` and \\(x + 1\\) after.")).toBe(
      "Use \\( before `code` and $x + 1$ after.",
    );
    expect(normalizeChatMarkdownMath("Use \\[ before `code` and \\] after.")).toBe(
      "Use \\[ before `code` and \\] after.",
    );

    const unclosedSlashAcrossFence = [
      "Start \\[",
      "",
      "~~~python",
      "x = 1",
      "~~~",
      "",
      "End \\]",
    ].join("\n");
    expect(normalizeChatMarkdownMath(unclosedSlashAcrossFence)).toBe(unclosedSlashAcrossFence);

    const unclosedDollarAcrossFence = ["$$unclosed", "", "~~~python", "y = 2$$", "~~~"].join("\n");
    expect(normalizeChatMarkdownMath(unclosedDollarAcrossFence)).toBe(unclosedDollarAcrossFence);

    // Escaped backticks and stray backticks in separate paragraphs are not code spans.
    expect(normalizeChatMarkdownMath("Literal \\`\\(x + 1\\)` here.")).toBe(
      "Literal \\`$x + 1$` here.",
    );
    expect(
      normalizeChatMarkdownMath(
        "Para 1 ` \\(x + 1\\).\n\nPara 2 \\(y + 2\\) and $\\texttt{para_id}$ `.",
      ),
    ).toBe("Para 1 ` $x + 1$.\n\nPara 2 $y + 2$ and $\\texttt{para\\_id}$ `.");

    // Collision markers and String.replace metacharacters inside code remain literal.
    const specialCode = [
      "CAFECODESPAN0X0END `\\(x\\) $& $$ $` $'`",
      "",
      "~~~python",
      "x = '$& $$ $` $''",
      "",
      "a = b + c",
      "~~~",
      "",
      "Compute \\(y + 1\\).",
    ].join("\n");
    expect(normalizeChatMarkdownMath(specialCode)).toBe(
      [
        "CAFECODESPAN0X0END `\\(x\\) $& $$ $` $'`",
        "",
        "~~~python",
        "x = '$& $$ $` $''",
        "",
        "a = b + c",
        "~~~",
        "",
        "Compute $y + 1$.",
      ].join("\n"),
    );
  });

  it("preserves list and blockquote indentation when converting fenced math blocks", () => {
    expect(
      normalizeChatMarkdownMath(
        [
          "1. Consider:",
          "",
          "   ```math",
          "   E = mc^2",
          "   ```",
          "",
          "   where $c$ is constant.",
        ].join("\n"),
      ),
    ).toBe(
      ["1. Consider:", "", "   $$", "   E = mc^2", "   $$", "", "   where $c$ is constant."].join(
        "\n",
      ),
    );

    expect(
      normalizeChatMarkdownMath(
        ["10. Formula:", "", "    ```math", "    x = \\texttt{source_id}", "    ```"].join("\n"),
      ),
    ).toBe(["10. Formula:", "", "    $$", "    x = \\texttt{source\\_id}", "    $$"].join("\n"));

    expect(
      normalizeChatMarkdownMath(
        ["- Equation:", "", "  ~~~latex", "  a = 1", "    = b + 2", "  ~~~"].join("\n"),
      ),
    ).toBe(["- Equation:", "", "  $$", "  a = 1", "    = b + 2", "  $$"].join("\n"));

    expect(normalizeChatMarkdownMath(["> ```tex", "> a^2 + b^2 = c^2", "> ```"].join("\n"))).toBe(
      ["> $$", "> a^2 + b^2 = c^2", "> $$"].join("\n"),
    );

    expect(normalizeChatMarkdownMath(["- ```math", "  E = mc^2", "  ```"].join("\n"))).toBe(
      ["- $$", "  E = mc^2", "  $$"].join("\n"),
    );

    const multiParagraphDisplay = ["$$", "x = 1", "", "a = b + c", "", "y = 2", "$$"].join("\n");
    expect(normalizeChatMarkdownMath(multiParagraphDisplay)).toBe(multiParagraphDisplay);
  });

  it("renders protected code fences, inline code, and indented math blocks cleanly through ReactMarkdown", () => {
    const markdown = [
      "Inline TeX in code: `\\(x + 1\\)` and real math \\(y + 2\\).",
      "",
      "~~~python",
      "x = 1",
      "",
      "a = b + c",
      "",
      "y = 2",
      "~~~",
      "",
      "1. Derived identity:",
      "",
      "   ```math",
      "   E = mc^2",
      "   ```",
      "",
      "   closing list text.",
    ].join("\n");

    const rendered = renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkGfm, remarkChatMath],
        },
        normalizeChatMarkdownMath(markdown),
      ),
    );

    expect(rendered).toContain("<code>\\(x + 1\\)</code>");
    expect(rendered).toContain('<code class="language-math math-inline">y + 2</code>');
    expect(rendered).toContain(
      '<code class="language-python">x = 1\n\na = b + c\n\ny = 2\n</code>',
    );
    expect(rendered).toContain(
      '<li>\n<p>Derived identity:</p>\n<pre><code class="language-math math-display">E = mc^2</code></pre>\n<p>closing list text.</p>\n</li>',
    );
  });

  it("maintains linear bounds on repeated unclosed delimiters, backslashes, and dense inline code", () => {
    const repeatedOpenParens = "\\(".repeat(20_000);
    expect(normalizeChatMarkdownMath(repeatedOpenParens)).toBe(repeatedOpenParens);

    const repeatedOpenBrackets = "\\[".repeat(20_000);
    expect(normalizeChatMarkdownMath(repeatedOpenBrackets)).toBe(repeatedOpenBrackets);

    const repeatedTableBrackets = `| ${"\\[".repeat(20_000)} |`;
    expect(normalizeChatMarkdownMath(repeatedTableBrackets)).toBe(repeatedTableBrackets);

    const denseInlineCodeLine = `${"`\\(c\\)` \\(x\\) ".repeat(3_000)}`;
    expect(normalizeChatMarkdownMath(denseInlineCodeLine)).toBe(
      `${"`\\(c\\)` $x$ ".repeat(3_000)}`,
    );

    const backslashRunInTexttt = `Formula value: $\\texttt{${"\\\\".repeat(15_000)}a_b}$`;
    expect(normalizeChatMarkdownMath(backslashRunInTexttt)).toBe(
      `Formula value: $\\texttt{${"\\\\".repeat(15_000)}a\\_b}$`,
    );

    const repeatedIndentedDisplayTexttt = Array.from(
      { length: 400 },
      (_, index) => `$$\n    \\texttt{first_${index}}\n\n    \\texttt{second_${index}}\n$$`,
    ).join("\n\n");
    const expectedIndentedDisplayTexttt = Array.from(
      { length: 400 },
      (_, index) => `$$\n    \\texttt{first\\_${index}}\n\n    \\texttt{second\\_${index}}\n$$`,
    ).join("\n\n");
    expect(normalizeChatMarkdownMath(repeatedIndentedDisplayTexttt)).toBe(
      expectedIndentedDisplayTexttt,
    );

    const repeatedTildeFences = Array.from(
      { length: 400 },
      (_, index) =>
        `~~~python\nx_${index} = 1\n\na = b + c\n\ny = 2\n~~~\n\nProse value for \\(z_${index}\\).`,
    ).join("\n\n");
    const expectedFences = Array.from(
      { length: 400 },
      (_, index) =>
        `~~~python\nx_${index} = 1\n\na = b + c\n\ny = 2\n~~~\n\nProse value for $z_${index}$.`,
    ).join("\n\n");
    expect(normalizeChatMarkdownMath(repeatedTildeFences)).toBe(expectedFences);
  });
});
