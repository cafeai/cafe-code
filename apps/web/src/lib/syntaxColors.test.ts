import { expect, it } from "vitest";
import { syntaxColors } from "./syntaxColors";
import { getChatCodeHighlighter } from "./chatCodeHighlighter";

it("preserves Pierre fallbacks in cached Shiki markup and source tokens", async () => {
  const highlighter = await getChatCodeHighlighter("typescript");
  const code = 'if (ok) return "test"; // comment';
  for (const theme of ["pierre-light", "pierre-dark"] as const) {
    const colors = syntaxColors(highlighter, theme, "typescript");
    const options = { theme, lang: "typescript", colorReplacements: colors };
    const html = highlighter.codeToHtml(code, options);
    const tokens = highlighter.codeToTokens(code, options).tokens.flat();
    for (const role of ["keyword", "string", "comment"]) {
      expect(html).toContain("var(--syntax-" + role + ",#");
      expect(tokens.some((t) => t.color?.startsWith("var(--syntax-" + role + ",#"))).toBe(true);
    }
    expect(syntaxColors(highlighter, theme, "ts")).toBe(colors);
    const diff = syntaxColors(highlighter, theme, "diff");
    expect(Object.values(diff).join(" ")).toContain("var(--syntax-inserted");
    expect(Object.values(diff).join(" ")).toContain("var(--syntax-deleted");
  }
});
