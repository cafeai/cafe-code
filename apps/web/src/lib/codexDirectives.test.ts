import { describe, expect, it } from "vitest";
import { ProviderDriverKind } from "@cafecode/contracts";
import { extractMarkdownLinkDestinations, resolveMarkdownFileLinkMeta } from "../markdown-links";
import { prepareChatMessageMarkdownCopyText } from "./chatClipboard";
import { projectCodexDirectives, type CodexDirective } from "./codexDirectives";
import { normalizeCodexFileCitations } from "./codexFileCitations";

const title = "Stopped opening VTube Studio";
const completion = '::browser-complete{title="' + title + '"}';
const template =
  '::artifact-template{skill_name="artifact-template-daily" skill_directory="/tmp/skills/daily" display_name="Daily report" artifact_kind="document"}';
const render = (result: CodexDirective) => result.title;

describe("Codex assistant directives", () => {
  it("recognizes a standalone activity outcome without interpreting its title as markup", () => {
    const text = '::browser-complete{title="Checked \\"[file](./a)\\" & 価格"}';
    expect(projectCodexDirectives(text, { phase: "commentary" }, JSON.stringify)).toBe(
      JSON.stringify({ kind: "computer-use", title: 'Checked "[file](./a)" & 価格' }),
    );
    expect(projectCodexDirectives(completion, { phase: "final_answer" }, render)).toBe(completion);
    expect(projectCodexDirectives("\n" + completion + "\r\n", {}, render)).toBe(
      "\n" + title + "\r\n",
    );
  });

  it.each([completion, template, template.replace("Daily report", "Team {A} report")])(
    "withholds each possible live prefix and restores unfinished history for %s",
    (text) => {
      for (let i = 1; i < text.length; i++) {
        const prefix = text.slice(0, i);
        expect(projectCodexDirectives(prefix, { streaming: true }, render), prefix).toBe("");
        expect(projectCodexDirectives(prefix, {}, render), prefix).toBe(prefix);
      }
      expect(projectCodexDirectives(text, { streaming: true }, render)).not.toBe(text);
    },
  );

  it("handles batch cards in prose, including image gallery kinds and partial tails", () => {
    const image = template
      .replace('artifact_kind="document"', 'artifact_kind="image" gallery_kind="product-design"')
      .replace("Daily report", "Diagram");
    const body = "Your templates\n\n" + template + "\n\n" + image;
    expect(projectCodexDirectives(body, { phase: "final_answer" }, render)).toBe(
      "Your templates\n\nDaily report\n\nDiagram",
    );
    expect(projectCodexDirectives(body.slice(0, -4), { streaming: true }, render)).toBe(
      "Your templates\n\nDaily report\n\n",
    );
    expect(projectCodexDirectives(body, { phase: "commentary" }, render)).toBe(body);
  });

  it.each([completion, template])(
    "preserves literal examples and Markdown containers for %s",
    (text) => {
      for (const example of [
        "    " + text,
        "> " + text,
        "- " + text,
        "\\" + text,
        "Example: " + text,
        text + " is an example.",
        "`" + text + "`",
        "~~~md\n" + text + "\n~~~",
        "<pre>\n" + text + "\n</pre>",
        "[" + text + "](https://example.test)",
        "$$\n" + text + "\n$$",
      ]) {
        expect(projectCodexDirectives(example, {}, render)).toBe(example);
      }
    },
  );

  it.each([
    completion + "\n\nMore commentary",
    "Intro\n\n" + completion,
    completion + "\n" + completion,
    '::browser-complete{title="a" title="b"}',
    '::browser-complete{title=""}',
    '::browser-complete{title="a\nb"}',
    '::browser-complete{title="foo" other="bar"}',
    '::browser-complete{title="' + "x".repeat(257) + '"}',
    '::browser-unknown{title="Other"}',
    "::browser-complex",
    template.replace("document", "site"),
    template.replace("document", "image"),
    template.replace("daily", "../daily"),
    template.replace("display_name", "skill_name"),
    template.replace("Daily report", "x".repeat(65)),
    template.replace("skills", "x".repeat(8192)),
    template.replace("}", ' unknown="value"}'),
  ])("keeps malformed, unsupported or diverged content literal (case %#)", (text) => {
    expect(projectCodexDirectives(text, { streaming: true }, render)).toBe(text);
  });

  it("copies assistant results as readable text without paths and preserves other providers", () => {
    const provider = ProviderDriverKind.make("codex");
    expect(prepareChatMessageMarkdownCopyText(completion, { provider })).toBe(title);
    const literal = "Reviewed :codex-file-citation{path=/tmp/a.pdf} $&";
    expect(
      prepareChatMessageMarkdownCopyText(
        completion.replace(title, () => literal),
        { provider },
      ),
    ).toBe(literal);
    expect(
      prepareChatMessageMarkdownCopyText(completion.slice(0, -1), { provider, streaming: true }),
    ).toBe("");
    expect(prepareChatMessageMarkdownCopyText("Here you go.\n\n" + template, { provider })).toBe(
      "Here you go.\n\nDaily report ($artifact-template-daily)",
    );
    expect(
      prepareChatMessageMarkdownCopyText(completion, {
        provider: ProviderDriverKind.make("claudeAgent"),
      }),
    ).toBe(completion);
  });
});

describe("normalizeCodexFileCitations", () => {
  const citation = ':codex-file-citation{path="/tmp/review (final).pdf" purpose="source"}';
  const link = "[review (final).pdf](</tmp/review%20(final).pdf>)";

  it("turns inline source and standalone output citations into Markdown links", () => {
    expect(
      normalizeCodexFileCitations(
        `See **page 4** of ${citation}.\n\n::codex-file-citation{purpose='output' artifact_kind=workbook path=/tmp/report.xlsx}`,
      ),
    ).toBe(`See **page 4** of ${link}.\n\n[report.xlsx](</tmp/report.xlsx>)`);
  });

  it.each([
    ["/tmp/Q%20?A#1 [review]_&.pdf", "/tmp/Q%20?A#1 [review]_&.pdf"],
    [String.raw`C:\repo\.reports\表 (1).pdf:4:2`, "C:/repo/.reports/表 (1).pdf:4:2"],
    [String.raw`\\host\share\Review.pdf`, String.raw`\\host\share\Review.pdf`],
    ["資料/Review A.pdf", "/repo/project/./資料/Review A.pdf"],
    [String.raw`/tmp/say \"hello\".pdf`, '/tmp/say "hello".pdf'],
  ])("preserves the exact destination of %s through file-link resolution", (path, expected) => {
    const cwd = "/repo/project";
    const result = normalizeCodexFileCitations(`:codex-file-citation{path="${path}"}`, cwd);
    const destinations = extractMarkdownLinkDestinations(result);
    expect(destinations).toHaveLength(1);
    expect(resolveMarkdownFileLinkMeta(destinations[0]?.value, cwd)?.targetPath).toBe(expected);
  });

  it("preserves citation examples and existing Markdown links", () => {
    const examples = [
      `\`${citation}\``,
      `> - Example\n>\n>   ~~~~mermaid\n>   A[${citation}]\n>   ~~~~`,
      `<pre>\n${citation}\n</pre>`,
      `[${citation}](https://example.test/report)`,
      `![${citation}](https://example.test/report.png)`,
      `[report]: https://example.test/report '${citation}'`,
      `$${citation}$`,
      `\\${citation}`,
      `!${citation}`,
    ].join("\n\n");
    expect(normalizeCodexFileCitations(`${examples}\n\nSee ${citation}.`)).toBe(
      `${examples}\n\nSee ${link}.`,
    );
  });

  it.each([
    ':codex-file-citation{path="/tmp/review.pdf"',
    ':codex-file-citation{purpose="source"}',
    ':codex-file-citation{path="/tmp/a.pdf" path="/tmp/b.pdf"}',
    ':codex-file-citation{path="/tmp/report\nname.pdf"}',
    ':codex-file-citation{path="javascript:alert(1)"}',
    ':codex-file-citation{path="https://example.test/review.pdf"}',
    ':codex-file-citation{path="//example.test/review.pdf"}',
    ':codex-file-citation{path="report.pdf"}', // An unbound relative path.
  ])("leaves unsupported or incomplete directives literal (%s)", (source) => {
    expect(normalizeCodexFileCitations(source)).toBe(source);
  });
});
