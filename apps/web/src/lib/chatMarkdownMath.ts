import katex from "katex";
import { decodeString } from "micromark-util-decode-string";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  extractMarkdownLinkDestinations,
  transformOutsideMarkdownLinkDestinations,
} from "../markdown-links";

/** Use the same TeX vocabulary for detection and display. Providers commonly
 * write \Sha for the Tate–Shafarevich group, which KaTeX doesn't define.
 * rehype-katex spreads these options for each render (including error retries).
 * Give each formula its own macro namespace so \gdef cannot change other cells
 * or messages. Expanding in KaTeX also preserves the original TeX annotation. */
export const chatKatexOptions = {
  strict: false,
  trust: false,
  get macros() {
    return { "\\Sha": "\\text{Ш}" };
  },
} as const;

const markdownCodeParser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .freeze();

const TEX_COMMAND_PATTERN =
  /\\(?:alpha|beta|bmod|cdot|cdots|delta|end|equiv|exists|forall|frac|gamma|in|int|lambda|ldots|left|mapsto|mathbb|mathbf|mathrm|operatorname|partial|pmod|prod|right|sqrt|sum|to|begin)\b/;
const TEX_OPERATOR_PATTERN = /(?:[_^{}=<>]|[∈∉≤≥≠≈≡→←↔∞]|\bmod\b)/;
const MARKDOWN_STRUCTURAL_LINE_PATTERN = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|\|)/;
const LONG_PROSE_WORD_PATTERN = /[A-Za-z]{3,}/g;
const WINDOWS_FORWARD_DRIVE_PATH_PATTERN = /(?:^|[\s"'([<{])[A-Za-z]:\//u;
const WINDOWS_BACKSLASH_DRIVE_CANDIDATE_PATTERN = /(?:^|[\s"'([<{])([A-Za-z]:\\([^\r\n]*))/u;
const HTML_CLASS_ATTRIBUTE_PATTERN = /\bclass="([^"]*)"/gu;
const KATEX_COMPACT_MATH_SEMANTIC_CLASS_TOKENS = new Set([
  "mrel",
  "mbin",
  "x-arrow",
  "mfrac",
  "sqrt",
]);
const KATEX_STRUCTURE_CLASS_TOKENS = new Set(["mfrac", "sqrt"]);
const KATEX_RELATION_INFIX_CLASS_TOKENS = new Set(["mrel", "x-arrow"]);
const KATEX_COMPACT_MATH_INFIX_CLASS_TOKENS = new Set(["mrel", "x-arrow", "mbin"]);
const KATEX_LEFT_OPERAND_CLASS_TOKENS = new Set(["mord", "mclose"]);
const KATEX_RIGHT_OPERAND_CLASS_TOKENS = new Set(["mord", "mop", "mopen", "mfrac", "sqrt"]);
const TEX_COMMAND_TOKEN_PATTERN = /\\([A-Za-z]+)/gu;
const MAX_COMPACT_TEX_VALIDATION_LENGTH = 512;
const WINDOWS_DOTFILE_SEGMENT_PATTERN =
  /\\(?:\.[A-Za-z_][A-Za-z0-9._-]{1,31})(?=$|[\\"'.,;:!?)\]}>*_~])/u;
const WINDOWS_ESCAPED_GROUP_SEGMENT_PATTERN = /\\(?:\([^)\s\\]*\\\)|\[[^\]\s\\]*\\\])/u;
const TEX_SPACING_COMMAND_PATTERN = /\\[,;:!]/u;
const WINDOWS_NON_STANDALONE_MARKDOWN_PATTERN =
  /\]\(|\]\[|\*|&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);|(?:^|[\s"'([<{])(?:__|~~)\S|\S(?:__|~~)(?:$|[\s"'),;:!?\]}>]|\.(?=$|\s))/iu;
const WINDOWS_STANDALONE_DRIVE_LINE_PATTERN = /^(?:["'(<{])?[A-Za-z]:[\\/][^\r\n]*$/u;
const WINDOWS_UNC_LINE_PATTERN =
  /^(?:["'(<{])?\\\\[^\s\\/:*?"<>|{}]+\\[^\\/:*?"<>|=^{}]+(?:\\[^\r\n]*)?$/u;
const WINDOWS_DOT_RELATIVE_LINE_PATTERN = /^(?:["'(<{])?\.\.?\\[^\s=^{}+<>]*$/u;
const WINDOWS_DOT_RELATIVE_SPACED_LINE_PATTERN = /^(?:["'(<{])?\.\.?\\[^\r\n:*?"<>|=^{}]+$/u;
const WINDOWS_DOT_RELATIVE_PATH_PATTERN = /(?:^|[\s"'([<{])\.\.?\\[^\s\\]+/u;
const WINDOWS_PURE_RELATIVE_PATH_LINE_PATTERN = /^(?:["'(<{])?([\p{L}\p{N}._-]+)\\[^\s=^<>]+$/u;
const WINDOWS_SPACED_RELATIVE_PATH_LINE_PATTERN =
  /^(?:["'(<{])?([\p{L}\p{N}._-]+)\\[^\r\n=*?"<>|^]+$/u;
const WINDOWS_FILENAME_LOCATION_SUFFIX_PATTERN =
  /(?::[1-9]\d*(?::[1-9]\d*)?|\([1-9]\d*(?:,[ \t]*[1-9]\d*)?\))$/u;
const WINDOWS_LEADING_LOCATION_SUFFIX_PATTERN =
  /^(?::[1-9]\d*(?::[1-9]\d*)?|\([1-9]\d*(?:,[ \t]*[1-9]\d*)?\))/u;
const WINDOWS_LETTER_EXTENSION_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/u;
const WINDOWS_NUMERIC_EXTENSION_PATTERN = /^(?:[0-9]+[A-Za-z][A-Za-z0-9_-]{0,14}|[0-9]{3})$/u;
const WINDOWS_PURE_THREE_DIGIT_EXTENSION_PATTERN = /^[0-9]{3}$/u;
const WINDOWS_SINGLE_VAR_MINUS_DIGITS_STEM_PATTERN = /^(?:\d*[A-Za-z])-\d+$/u;
const WINDOWS_DATED_OR_VERSIONED_STEM_PATTERN =
  /(?:^|[._-])(?:(?:19|20)\d{2}[-_]\d{2}[-_]\d{2}|v[0-9]+)$/iu;
const OPEN_SOURCE_LOCATION_AT_SPACE_PATTERN = /\([1-9]\d*,$/u;
const SOURCE_LOCATION_CONTINUATION_PATTERN = /^[ \t]+[1-9]\d*\)/u;
const MAX_INLINE_PATH_SPACE_LOOKAHEAD_WORDS = 6;
const STANDALONE_MATH_FUNCTION_PREFIXES = new Set([
  "sin",
  "cos",
  "tan",
  "sec",
  "csc",
  "cot",
  "log",
  "exp",
  "lim",
  "sup",
  "inf",
  "max",
  "min",
  "det",
  "dim",
  "ker",
  "gcd",
  "mod",
]);
const WINDOWS_RELATIVE_FILE_PATH_PATTERN =
  /(?:^|[\s"'([<{])(?:[\p{L}\p{N}._-]+\\)+[\p{L}\p{N}._-]+\.[A-Za-z][A-Za-z0-9]{0,7}(?=$|[\s"'.,;:!?)\]}>])/u;
const AMOUNT_START = /^[+-]?(?:\d|\.\d)/u;
const EMPHASIS_END = /(?:\*\*|__|~~)(?=\s|[.,;:!?—–)]|$)/u;
const EMPHASIS_AT_END = /(?:\*\*|__|~~)$/u;
const DOLLAR_DISPLAY_DELIMITER_LINE_PATTERN = /^((?:[ \t]*>[ \t]*)*)[ \t]*\$\$[ \t]*$/;

interface SourceRange {
  readonly start: number;
  readonly end: number;
}

interface MarkdownCodeNodeSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: "fenced" | "indented" | "inline";
  readonly lang?: string | null | undefined;
  readonly value?: string | undefined;
}

/** Shared by math-only text repairs and the Markdown tokenizer. */
export function hasChatInlineMathBoundaries(source: string, nextCode: number | null): boolean {
  // `$5 and $10` is currency, not a formula ending immediately before `10`.
  // Matching optional padding keeps `$ x $` valid while rejecting `$5 and $x$`
  // at the price, allowing a subsequent parse attempt to recognize `$x$`.
  const closesBeforeNumber = nextCode !== null && nextCode >= 48 && nextCode <= 57;
  const hasOpeningPadding = /\s/u.test(source[1] ?? "");
  const hasClosingPadding = /\s/u.test(source.at(-2) ?? "");
  const content = source.slice(1, -1);

  // A price can close emphasis before a later formula opens it again, as in
  // `**$5 per item** and **$x$**`. Reject this crossing even if the second
  // dollar is currently the end of a partial stream. Checking both boundaries
  // keeps isolated math operators and literal stars inside TeX text intact.
  const crossesAmountEmphasis =
    AMOUNT_START.test(content) &&
    EMPHASIS_AT_END.test(content) &&
    EMPHASIS_END.test(content.slice(0, -2));
  return !closesBeforeNumber && hasOpeningPadding === hasClosingPadding && !crossesAmountEmphasis;
}

function mayContainMarkdownCode(text: string): boolean {
  return text.includes("`") || text.includes("~~~") || text.includes("\t") || text.includes("    ");
}

function collectMarkdownCodeNodes(source: string): ReadonlyArray<MarkdownCodeNodeSpan> {
  if (!mayContainMarkdownCode(source)) return [];

  const tree = markdownCodeParser.parse(source);
  const pending: Array<typeof tree | (typeof tree.children)[number]> = [tree];
  const spans: MarkdownCodeNodeSpan[] = [];

  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;

    if (node.type === "code") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined && end > start) {
        // In micromark, `codeFenced` enters directly at the opening `` ` `` or
        // `~` fence sequence, whereas `codeIndented` enters at the leading
        // 4-column space/tab prefix.
        const firstChar = source[start];
        const kind = firstChar === "`" || firstChar === "~" ? "fenced" : "indented";
        spans.push({
          start,
          end,
          kind,
          lang: node.lang,
          value: node.value,
        });
      }
      continue;
    }

    if (node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined && end > start) {
        spans.push({ start, end, kind: "inline" });
      }
      continue;
    }

    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        const child = node.children[index];
        if (child) pending.push(child);
      }
    }
  }

  return spans;
}

function isMathFenceLanguage(lang: string | null | undefined): boolean {
  if (!lang) return false;
  const normalized = lang.toLowerCase();
  return normalized === "math" || normalized === "latex" || normalized === "tex";
}

function countLineBreaks(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "\r") {
      count += 1;
      if (text[index + 1] === "\n") index += 1;
    } else if (ch === "\n") {
      count += 1;
    }
  }
  return count;
}

function isClosedFencedCodeSpan(source: string, span: MarkdownCodeNodeSpan): boolean {
  if (span.kind !== "fenced") return false;
  const raw = source.slice(span.start, span.end);
  const marker = raw[0];
  if (marker !== "`" && marker !== "~") return false;
  const fenceLength = characterRunLength(raw, 0, marker);
  if (fenceLength < 3) return false;

  const lastBreakIndex = Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r"));
  if (lastBreakIndex < 0) return false;

  const lastLine = raw.slice(lastBreakIndex + 1);
  let closeEnd = lastLine.length;
  while (closeEnd > 0 && (lastLine[closeEnd - 1] === " " || lastLine[closeEnd - 1] === "\t")) {
    closeEnd -= 1;
  }
  let closeStart = closeEnd;
  while (closeStart > 0 && lastLine[closeStart - 1] === marker) {
    closeStart -= 1;
  }
  if (closeEnd - closeStart < fenceLength) return false;

  for (let index = 0; index < closeStart; index += 1) {
    const ch = lastLine[index];
    if (ch !== " " && ch !== "\t" && ch !== ">") return false;
  }

  // Distinguish a real closing fence from an unclosed fence whose final body
  // line happens to be 4-space-indented fence markers (e.g. `    ``` `). A
  // closed non-empty fence strips both its opening and closing line breaks from
  // `node.value`, whereas an unclosed fence ending in non-empty content strips
  // only the opening line break.
  const value = span.value ?? "";
  if (value.length === 0) return false;
  return countLineBreaks(raw) - countLineBreaks(value) === 2;
}

function isRenderableMathFenceBody(body: ReadonlyArray<string>): boolean {
  const contentLines = trimBlankEdgeLines(body);
  if (contentLines.length === 0) return false;

  // `tex` and `latex` fences are ambiguous: providers use them both for a
  // single formula and for copyable LaTeX document source. The latter can
  // contain prose, nested math delimiters, labels, and theorem environments,
  // none of which may be wrapped in one outer `$$...$$` block. Reuse the
  // conservative standalone-math classifier so a false negative remains a
  // readable code block, while a false positive would become a visible KaTeX
  // parse failure and could consume subsequent prose.
  return contentLines.every(isStandaloneMathLine);
}

function computeContinuationPrefix(openingPrefix: string): string {
  return openingPrefix.replace(/[^>\t ]/g, " ");
}

function formatConvertedMathFence(source: string, span: MarkdownCodeNodeSpan): string | null {
  // Do not speculate while a provider is still streaming an unterminated
  // fence. Its first line can look equation-shaped before later LaTeX prose
  // arrives. Waiting for the closing fence prevents the renderer from
  // oscillating between KaTeX and source-code interpretations mid-stream.
  if (!isMathFenceLanguage(span.lang) || !isClosedFencedCodeSpan(source, span)) {
    return null;
  }

  const raw = source.slice(span.start, span.end);
  const bodyLines = trimBlankEdgeLines((span.value ?? "").split(/\r?\n|\r/));
  if (!isRenderableMathFenceBody(bodyLines)) {
    return null;
  }

  let lineStart = span.start;
  while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r") {
    lineStart -= 1;
  }
  const openingPrefix = source.slice(lineStart, span.start);
  const continuationPrefix = computeContinuationPrefix(openingPrefix);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";

  // `span.start` begins right after `openingPrefix` (e.g. list indentation,
  // list marker, or blockquote `>`), so replacing `[span.start, span.end]`
  // keeps line 1's container prefix intact while aligning every body line and
  // the closing `$$` to the matching continuation prefix.
  const lines = ["$$"];
  for (const bodyLine of bodyLines) {
    lines.push(
      bodyLine.length === 0 ? continuationPrefix.trimEnd() : `${continuationPrefix}${bodyLine}`,
    );
  }
  lines.push(`${continuationPrefix}$$`);
  return lines.join(eol);
}

function allocateCodeMarkerPrefix(source: string): string {
  const existingMarkers = new Set<string>();
  for (const match of source.matchAll(/CAFECODESPAN(\d+)X/g)) {
    const id = match[1];
    if (id !== undefined) existingMarkers.add(id);
  }
  let markerIndex = 0;
  while (existingMarkers.has(String(markerIndex))) markerIndex += 1;
  return `CAFECODESPAN${markerIndex}X`;
}

function restorePlaceholders(
  text: string,
  markerPrefix: string,
  originals: ReadonlyArray<string>,
): string {
  let cursor = 0;
  let nextIndex = text.indexOf(markerPrefix, cursor);
  if (nextIndex < 0) return text;

  const output: string[] = [];
  while (nextIndex >= 0) {
    output.push(text.slice(cursor, nextIndex));
    const digitsStart = nextIndex + markerPrefix.length;
    let digitsEnd = digitsStart;
    while (digitsEnd < text.length) {
      const code = text.charCodeAt(digitsEnd);
      if (code < 48 || code > 57) break;
      digitsEnd += 1;
    }
    if (digitsEnd > digitsStart && text.startsWith("END", digitsEnd)) {
      const original = originals[Number(text.slice(digitsStart, digitsEnd))];
      if (original !== undefined) {
        output.push(original);
        cursor = digitsEnd + 3;
        nextIndex = text.indexOf(markerPrefix, cursor);
        continue;
      }
    }
    output.push(markerPrefix);
    cursor = digitsStart;
    nextIndex = text.indexOf(markerPrefix, cursor);
  }
  output.push(text.slice(cursor));
  return output.join("");
}

function forEachSegmentOutsidePlaceholders(
  text: string,
  markerPrefix: string | null,
  onSegment: (start: number, end: number) => void,
  onPlaceholder: (start: number, end: number) => void,
): void {
  if (markerPrefix === null) {
    onSegment(0, text.length);
    return;
  }

  let cursor = 0;
  let nextIndex = text.indexOf(markerPrefix, cursor);
  while (nextIndex >= 0) {
    if (nextIndex > cursor) {
      onSegment(cursor, nextIndex);
    }
    let tokenEnd = nextIndex + markerPrefix.length;
    while (tokenEnd < text.length) {
      const code = text.charCodeAt(tokenEnd);
      if (code < 48 || code > 57) break;
      tokenEnd += 1;
    }
    if (text.startsWith("END", tokenEnd)) {
      tokenEnd += 3;
    }
    onPlaceholder(nextIndex, tokenEnd);
    cursor = tokenEnd;
    nextIndex = text.indexOf(markerPrefix, cursor);
  }
  if (cursor < text.length) {
    onSegment(cursor, text.length);
  }
}

function filterCodeSpansOutsideClosedDisplayMath(
  source: string,
  spans: ReadonlyArray<MarkdownCodeNodeSpan>,
): ReadonlyArray<MarkdownCodeNodeSpan> {
  if (!source.includes("$$")) return spans;

  let hasIndentedSpan = false;
  for (const span of spans) {
    if (span.kind === "indented") {
      hasIndentedSpan = true;
      break;
    }
  }
  if (!hasIndentedSpan) return spans;

  const nonIndentedSpans = spans.filter((span) => span.kind !== "indented");
  const closedDisplayRanges = findClosedDollarDisplayRanges(source, nonIndentedSpans);
  if (closedDisplayRanges.length === 0) return spans;

  const filtered: MarkdownCodeNodeSpan[] = [];
  let displayIndex = 0;

  for (const span of spans) {
    if (span.kind !== "indented") {
      filtered.push(span);
      continue;
    }

    while (displayIndex < closedDisplayRanges.length) {
      const container = closedDisplayRanges[displayIndex];
      if (!container || container.end >= span.end) break;
      displayIndex += 1;
    }
    const container = closedDisplayRanges[displayIndex];
    if (!container || span.start < container.start || span.end > container.end) {
      filtered.push(span);
    }
  }

  return filtered;
}

function normalizeMathFencesAndProtectCode(
  source: string,
  transform: (maskedText: string, markerPrefix: string | null) => string,
): string {
  const spans = filterCodeSpansOutsideClosedDisplayMath(source, collectMarkdownCodeNodes(source));
  if (spans.length === 0) {
    return transform(source, null);
  }

  let markerPrefix: string | null = null;
  const originals: string[] = [];
  const pieces: string[] = [];
  let cursor = 0;

  for (const span of spans) {
    if (span.start < cursor) continue;
    pieces.push(source.slice(cursor, span.start));

    const convertedMath = formatConvertedMathFence(source, span);
    if (convertedMath !== null) {
      pieces.push(convertedMath);
    } else {
      markerPrefix ??= allocateCodeMarkerPrefix(source);
      pieces.push(`${markerPrefix}${originals.length}END`);
      originals.push(source.slice(span.start, span.end));
    }

    cursor = span.end;
  }

  pieces.push(source.slice(cursor));
  const transformed = transform(pieces.join(""), markerPrefix);
  return markerPrefix === null
    ? transformed
    : restorePlaceholders(transformed, markerPrefix, originals);
}

function trimBlankEdgeLines(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? "").trim().length === 0) {
    start += 1;
  }
  while (end > start && (lines[end - 1] ?? "").trim().length === 0) {
    end -= 1;
  }
  return lines.slice(start, end);
}

function findNextUnescapedDelimiter(
  text: string,
  delimiter: string,
  fromIndex: number,
  limit: number,
): number {
  let cursor = fromIndex;
  while (cursor < limit) {
    const found = text.indexOf(delimiter, cursor);
    if (found < 0 || found + delimiter.length > limit) return -1;
    if (!isEscapedCharacter(text, found)) return found;
    cursor = found + 1;
  }
  return -1;
}

function findLastNewlineInRange(text: string, minIndex: number, maxIndexExclusive: number): number {
  for (let index = maxIndexExclusive - 1; index >= minIndex; index -= 1) {
    if (text[index] === "\n") return index;
  }
  return -1;
}

function replaceDelimitedInRange(
  text: string,
  rangeStart: number,
  rangeEnd: number,
  open: string,
  close: string,
  stopAtNewline: boolean,
  format: (math: string, openIndex: number, closeEnd: number) => string,
  output: string[],
): void {
  let cursor = rangeStart;
  let closeIndex = -1;

  while (cursor < rangeEnd) {
    const openIndex = findNextUnescapedDelimiter(text, open, cursor, rangeEnd);
    if (openIndex < 0) {
      output.push(text.slice(cursor, rangeEnd));
      return;
    }

    const contentStart = openIndex + open.length;
    if (closeIndex < contentStart) {
      closeIndex = findNextUnescapedDelimiter(text, close, contentStart, rangeEnd);
    }
    if (closeIndex < 0) {
      output.push(text.slice(cursor, rangeEnd));
      return;
    }

    if (stopAtNewline) {
      const newlineIndex = findLastNewlineInRange(text, contentStart, closeIndex);
      if (newlineIndex >= contentStart) {
        output.push(text.slice(cursor, newlineIndex + 1));
        cursor = newlineIndex + 1;
        continue;
      }
    }

    if (openIndex > cursor) {
      output.push(text.slice(cursor, openIndex));
    }
    const closeEnd = closeIndex + close.length;
    output.push(format(text.slice(contentStart, closeIndex), openIndex, closeEnd));
    cursor = closeEnd;
  }
}

function needsLeadingDisplayBreak(text: string, offset: number): boolean {
  if (offset === 0) return false;
  let cursor = offset - 1;
  while (cursor >= 0) {
    const ch = text[cursor] ?? "";
    if (ch === "\n") return false;
    if (!/\s/.test(ch)) return true;
    cursor -= 1;
  }
  return true;
}

function needsTrailingDisplayBreak(text: string, endOffset: number): boolean {
  if (endOffset >= text.length) return false;
  let cursor = endOffset;
  while (cursor < text.length) {
    const ch = text[cursor] ?? "";
    if (ch === "\n") return false;
    if (!/\s/.test(ch)) return true;
    cursor += 1;
  }
  return true;
}

function normalizeStandaloneSlashDisplayDelimiters(
  text: string,
  markerPrefix: string | null,
): string {
  if (!text.includes("\\[")) return text;

  const lines = text.split("\n");
  const output: string[] = [];
  let activeBlock: {
    readonly indent: string;
    readonly rawLines: string[];
    readonly body: string[];
    readonly hasCarriageReturn: boolean;
  } | null = null;

  const flushAbortedBlock = () => {
    if (!activeBlock) return;
    output.push(...activeBlock.rawLines);
    activeBlock = null;
  };

  for (const rawLine of lines) {
    const hasCarriageReturn = rawLine.endsWith("\r");
    const line = hasCarriageReturn ? rawLine.slice(0, -1) : rawLine;
    const containsCodePlaceholder = markerPrefix !== null && line.includes(markerPrefix);

    if (activeBlock) {
      if (containsCodePlaceholder) {
        flushAbortedBlock();
        output.push(rawLine);
        continue;
      }

      if (line.trim() === "\\]") {
        const { indent } = activeBlock;
        const cr = activeBlock.hasCarriageReturn ? "\r" : "";
        const body = trimBlankEdgeLines(activeBlock.body).map((bodyLine) =>
          bodyLine.startsWith(indent) ? bodyLine.slice(indent.length) : bodyLine,
        );

        // Preserve the list/blockquote continuation indentation on both
        // delimiters and content. Mixing an indented opening delimiter with a
        // column-zero closing delimiter makes remark-math split the block and
        // can turn the following prose into accidental display math.
        output.push(`${indent}$$${cr}`);
        for (const bodyLine of body) {
          output.push(`${indent}${bodyLine}${cr}`);
        }
        output.push(`${indent}$$${cr}`);
        activeBlock = null;
        continue;
      }

      activeBlock.rawLines.push(rawLine);
      activeBlock.body.push(line);
      continue;
    }

    if (!containsCodePlaceholder && line.trim() === "\\[") {
      const indent = line.slice(0, line.indexOf("\\["));
      activeBlock = { indent, rawLines: [rawLine], body: [], hasCarriageReturn };
      continue;
    }

    output.push(rawLine);
  }

  flushAbortedBlock();

  return output.join("\n");
}

function normalizeInlineSlashDisplayDelimiters(text: string, markerPrefix: string | null): string {
  if (!text.includes("\\[")) return text;

  const output: string[] = [];
  forEachSegmentOutsidePlaceholders(
    text,
    markerPrefix,
    (start, end) => {
      replaceDelimitedInRange(
        text,
        start,
        end,
        "\\[",
        "\\]",
        false,
        (math, openIndex, closeEnd) => {
          const needsLeadingBreak = needsLeadingDisplayBreak(text, openIndex);
          const needsTrailingBreak = needsTrailingDisplayBreak(text, closeEnd);
          return `${needsLeadingBreak ? "\n\n" : ""}$$\n${math.trim()}\n$$${needsTrailingBreak ? "\n\n" : ""}`;
        },
        output,
      );
    },
    (start, end) => {
      output.push(text.slice(start, end));
    },
  );
  return output.join("");
}

function normalizeInlineSlashMathDelimiters(text: string, markerPrefix: string | null): string {
  if (!text.includes("\\(")) return text;

  const output: string[] = [];
  forEachSegmentOutsidePlaceholders(
    text,
    markerPrefix,
    (start, end) => {
      replaceDelimitedInRange(
        text,
        start,
        end,
        "\\(",
        "\\)",
        true,
        (math) => `$${math.trim()}$`,
        output,
      );
    },
    (start, end) => {
      output.push(text.slice(start, end));
    },
  );
  return output.join("");
}

function normalizeLatexDelimiters(text: string, markerPrefix: string | null): string {
  const standaloneNormalized = normalizeStandaloneSlashDisplayDelimiters(text, markerPrefix);
  const displayNormalized = normalizeInlineSlashDisplayDelimiters(
    standaloneNormalized,
    markerPrefix,
  );
  return normalizeInlineSlashMathDelimiters(displayNormalized, markerPrefix);
}

const GFM_DELIMITER_ROW_CANDIDATE = /^[ \t>]*[|:-][ \t|:-]*\r?$/m;

function collectGfmTableRowLines(text: string): ReadonlySet<number> {
  const tree = markdownCodeParser.parse(text);
  const pending: Array<typeof tree | (typeof tree.children)[number]> = [tree];
  const rowLines = new Set<number>();

  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;

    if (node.type === "tableRow") {
      const startLine = node.position?.start.line;
      const endLine = node.position?.end.line;
      if (startLine !== undefined && endLine !== undefined) {
        for (let line = startLine; line <= endLine; line += 1) {
          rowLines.add(line);
        }
      }
      continue;
    }

    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        pending.push(child);
      }
    }
  }

  return rowLines;
}

function normalizeTableRowMathDelimiters(text: string, markerPrefix: string | null): string {
  if (
    !text.includes("|") ||
    (!text.includes("$$") && !text.includes("\\[")) ||
    // Parsing repeats for each streamed update, so do it only once a line that
    // could be a table's delimiter row has arrived.
    !GFM_DELIMITER_ROW_CANDIDATE.test(text)
  ) {
    return text;
  }

  const tableRowLines = collectGfmTableRowLines(text);
  if (tableRowLines.size === 0) {
    return text;
  }

  const lines = text.split("\n");
  const output: string[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    if (!tableRowLines.has(lineIndex + 1) || (!line.includes("$$") && !line.includes("\\["))) {
      output.push(line);
      continue;
    }

    // GFM table cells cannot contain real block math. Providers sometimes put
    // same-line display delimiters inside a table cell to mean "large formula";
    // keeping `$$...$$` or `\[...\]` there can break table parsing after a
    // reload. Render it as inline math so the table remains structurally valid
    // and the formula can scroll with the table.
    const normalizedPieces: string[] = [];
    forEachSegmentOutsidePlaceholders(
      line,
      markerPrefix,
      (start, end) => {
        const afterDollars: string[] = [];
        replaceDelimitedInRange(
          line,
          start,
          end,
          "$$",
          "$$",
          false,
          (math) => `$${math.trim()}$`,
          afterDollars,
        );
        const chunk = afterDollars.join("");
        replaceDelimitedInRange(
          chunk,
          0,
          chunk.length,
          "\\[",
          "\\]",
          false,
          (math) => `$${math.trim()}$`,
          normalizedPieces,
        );
      },
      (start, end) => {
        normalizedPieces.push(line.slice(start, end));
      },
    );
    output.push(normalizedPieces.join(""));
  }

  return output.join("\n");
}

function normalizeDollarDisplayDelimiters(text: string, markerPrefix: string | null): string {
  if (!text.includes("$$")) return text;

  const lines = text.split("\n");
  const output: string[] = [];
  let activeBlock: {
    readonly indent: string;
    readonly rawLines: string[];
    readonly body: string[];
    readonly hasCarriageReturn: boolean;
  } | null = null;

  const flushAbortedBlock = () => {
    if (!activeBlock) return;
    output.push(...activeBlock.rawLines);
    activeBlock = null;
  };

  const emitDisplayBlock = (
    indent: string,
    bodyLines: ReadonlyArray<string>,
    hasCarriageReturn: boolean,
  ) => {
    const cr = hasCarriageReturn ? "\r" : "";
    const body = trimBlankEdgeLines(bodyLines).map((bodyLine) =>
      bodyLine.startsWith(indent) ? bodyLine.slice(indent.length) : bodyLine,
    );

    output.push(`${indent}$$${cr}`);
    for (const bodyLine of body) {
      output.push(`${indent}${bodyLine}${cr}`);
    }
    output.push(`${indent}$$${cr}`);
  };

  for (const rawLine of lines) {
    const hasCarriageReturn = rawLine.endsWith("\r");
    const line = hasCarriageReturn ? rawLine.slice(0, -1) : rawLine;
    const containsCodePlaceholder = markerPrefix !== null && line.includes(markerPrefix);

    if (activeBlock) {
      if (containsCodePlaceholder) {
        flushAbortedBlock();
        output.push(rawLine);
        continue;
      }

      const closeIndex = line.indexOf("$$");
      if (closeIndex >= 0 && line.slice(closeIndex + 2).trim().length === 0) {
        activeBlock.body.push(line.slice(0, closeIndex));
        emitDisplayBlock(activeBlock.indent, activeBlock.body, activeBlock.hasCarriageReturn);
        activeBlock = null;
        continue;
      }

      activeBlock.rawLines.push(rawLine);
      activeBlock.body.push(line);
      continue;
    }

    if (containsCodePlaceholder) {
      output.push(rawLine);
      continue;
    }

    const openMatch = line.match(/^([ \t]*)\$\$(.*)$/);
    if (!openMatch) {
      output.push(rawLine);
      continue;
    }

    const [, indent = "", afterOpen = ""] = openMatch;
    const sameLineCloseIndex = afterOpen.indexOf("$$");
    if (sameLineCloseIndex >= 0) {
      const afterClose = afterOpen.slice(sameLineCloseIndex + 2);
      if (afterClose.trim().length === 0) {
        emitDisplayBlock(indent, [afterOpen.slice(0, sameLineCloseIndex)], hasCarriageReturn);
        continue;
      }

      output.push(rawLine);
      continue;
    }

    activeBlock = {
      indent,
      rawLines: [rawLine],
      body: [afterOpen],
      hasCarriageReturn,
    };
  }

  flushAbortedBlock();

  return output.join("\n");
}

function countLeadingQuoteMarkers(line: string): number {
  let count = 0;
  let index = 0;
  while (index < line.length) {
    while (index < line.length && (line[index] === " " || line[index] === "\t")) {
      index += 1;
    }
    if (line[index] !== ">") break;
    count += 1;
    index += 1;
  }
  return count;
}

function findClosedDollarDisplayRanges(
  text: string,
  excludedRanges: ReadonlyArray<SourceRange> = [],
): ReadonlyArray<SourceRange> {
  if (!text.includes("$$")) return [];

  const ranges: SourceRange[] = [];
  let excludedIndex = 0;
  let openStart: number | null = null;
  let openQuoteDepth = 0;
  let lineStart = 0;

  while (lineStart <= text.length) {
    const nextNewline = text.indexOf("\n", lineStart);
    const lineEnd = nextNewline < 0 ? text.length : nextNewline;

    while (excludedIndex < excludedRanges.length) {
      const excluded = excludedRanges[excludedIndex];
      if (!excluded || excluded.end > lineStart) break;
      excludedIndex += 1;
    }
    const excluded = excludedRanges[excludedIndex];
    const overlapsExcluded =
      excluded !== undefined && excluded.start < lineEnd && excluded.end > lineStart;

    if (overlapsExcluded) {
      openStart = null;
    } else {
      const rawLine =
        lineEnd > lineStart && text[lineEnd - 1] === "\r"
          ? text.slice(lineStart, lineEnd - 1)
          : text.slice(lineStart, lineEnd);

      const delimiterMatch = rawLine.match(DOLLAR_DISPLAY_DELIMITER_LINE_PATTERN);
      if (delimiterMatch) {
        const quoteDepth = countLeadingQuoteMarkers(delimiterMatch[1] ?? "");
        if (openStart === null) {
          openStart = lineStart;
          openQuoteDepth = quoteDepth;
        } else if (quoteDepth === openQuoteDepth) {
          ranges.push({ start: openStart, end: lineEnd });
          openStart = null;
        } else if (quoteDepth < openQuoteDepth) {
          openStart = lineStart;
          openQuoteDepth = quoteDepth;
        }
      } else if (openStart !== null && openQuoteDepth > 0) {
        if (countLeadingQuoteMarkers(rawLine) < openQuoteDepth) {
          openStart = null;
        }
      }
    }

    if (nextNewline < 0) break;
    lineStart = nextNewline + 1;
  }

  return ranges;
}

function removeTexSyntaxForProseCheck(line: string): string {
  return line
    .replace(
      /\\(?:operatorname|mathrm|mathbf|mathit|mathsf|mathtt|mathcal|mathbb|mathfrak|mathscr)\*?\s*\{[^{}]*\}/g,
      " ",
    )
    .replace(/\\[A-Za-z]+[*]?/g, " ")
    .replace(/\\./g, " ")
    .replace(/[0-9_^{}/()[\].,;:=+\-<>|*&%$#~!?'"]/g, " ")
    .replace(/[∈∉≤≥≠≈≡→←↔∞]/g, " ");
}

function renderKatexSafely(source: string): string | null {
  if (source.length === 0 || source.length > MAX_COMPACT_TEX_VALIDATION_LENGTH) {
    return null;
  }
  try {
    return katex.renderToString(source, {
      ...chatKatexOptions,
      displayMode: true,
      output: "html",
      throwOnError: true,
      strict: "ignore",
    });
  } catch {
    return null;
  }
}

function hasKatexClassTokens(html: string | null, allowedTokens: ReadonlySet<string>): boolean {
  if (html === null) {
    return false;
  }
  HTML_CLASS_ATTRIBUTE_PATTERN.lastIndex = 0;
  let match = HTML_CLASS_ATTRIBUTE_PATTERN.exec(html);
  while (match !== null) {
    const classes = match[1]!.split(/\s+/u);
    if (classes.some((token) => allowedTokens.has(token))) {
      return true;
    }
    match = HTML_CLASS_ATTRIBUTE_PATTERN.exec(html);
  }
  return false;
}

function hasKatexSemanticMathClass(html: string | null): boolean {
  return hasKatexClassTokens(html, KATEX_COMPACT_MATH_SEMANTIC_CLASS_TOKENS);
}

/**
 * Require structural KaTeX classes (`mfrac`, `sqrt`) or an infix mathematical
 * class (`mrel`, `x-arrow`, or optionally `mbin`) flanked by a preceding
 * operand (`mord`/`mclose`, not a bare operator prefix like `\log`) and a
 * following operand. This prevents initial relation directories such as
 * `C:\in\alpha-2026.7z` or `C:\to\beta` from manufacturing math evidence.
 */
function hasKatexClassesWithOperands(
  html: string | null,
  infixTokens: ReadonlySet<string>,
): boolean {
  if (html === null) {
    return false;
  }
  let seenLeftOperand = false;
  let seenInfixAfterLeft = false;
  HTML_CLASS_ATTRIBUTE_PATTERN.lastIndex = 0;
  let match = HTML_CLASS_ATTRIBUTE_PATTERN.exec(html);
  while (match !== null) {
    const classes = match[1]!.split(/\s+/u);
    let isStructure = false;
    let isInfix = false;
    let isLeftOperand = false;
    let isRightOperand = false;
    for (const token of classes) {
      if (KATEX_STRUCTURE_CLASS_TOKENS.has(token)) isStructure = true;
      if (infixTokens.has(token)) isInfix = true;
      if (KATEX_LEFT_OPERAND_CLASS_TOKENS.has(token)) isLeftOperand = true;
      if (KATEX_RIGHT_OPERAND_CLASS_TOKENS.has(token)) isRightOperand = true;
    }
    if (isStructure) {
      return true;
    }
    if (seenInfixAfterLeft && isRightOperand && !isInfix) {
      return true;
    }
    if (seenLeftOperand && isInfix) {
      seenInfixAfterLeft = true;
    }
    if (isLeftOperand && !isInfix) {
      seenLeftOperand = true;
    }
    match = HTML_CLASS_ATTRIBUTE_PATTERN.exec(html);
  }
  return false;
}

function hasKatexRelationOrStructureWithOperands(html: string | null): boolean {
  return hasKatexClassesWithOperands(html, KATEX_RELATION_INFIX_CLASS_TOKENS);
}

function hasKatexSemanticMathClassWithOperands(html: string | null): boolean {
  return hasKatexClassesWithOperands(html, KATEX_COMPACT_MATH_INFIX_CLASS_TOKENS);
}

function countKatexClassToken(html: string | null, className: string): number {
  if (html === null) {
    return 0;
  }
  let count = 0;
  HTML_CLASS_ATTRIBUTE_PATTERN.lastIndex = 0;
  let match = HTML_CLASS_ATTRIBUTE_PATTERN.exec(html);
  while (match !== null) {
    const classes = match[1]!.split(/\s+/u);
    if (classes.includes(className)) {
      count += 1;
    }
    match = HTML_CLASS_ATTRIBUTE_PATTERN.exec(html);
  }
  return count;
}

const katexBinaryOperatorCommandCache = new Map<string, boolean>();
const katexOperatorCommandCache = new Map<string, boolean>();

function isKatexBinaryOperatorCommand(commandName: string): boolean {
  const cached = katexBinaryOperatorCommandCache.get(commandName);
  if (cached !== undefined) {
    return cached;
  }
  const result = countKatexClassToken(renderKatexSafely(`a\\${commandName} b`), "mbin") > 0;
  if (katexBinaryOperatorCommandCache.size < 512) {
    katexBinaryOperatorCommandCache.set(commandName, result);
  }
  return result;
}

function isKatexOperatorCommand(commandName: string): boolean {
  const cached = katexOperatorCommandCache.get(commandName);
  if (cached !== undefined) {
    return cached;
  }
  const result = countKatexClassToken(renderKatexSafely(`\\${commandName}`), "mop") > 0;
  if (katexOperatorCommandCache.size < 512) {
    katexOperatorCommandCache.set(commandName, result);
  }
  return result;
}

function hasKatexOperatorCommand(expr: string): boolean {
  TEX_COMMAND_TOKEN_PATTERN.lastIndex = 0;
  let match = TEX_COMMAND_TOKEN_PATTERN.exec(expr);
  while (match !== null) {
    if (isKatexOperatorCommand(match[1]!)) {
      return true;
    }
    match = TEX_COMMAND_TOKEN_PATTERN.exec(expr);
  }
  return false;
}

function hasMathematicalContinuationAfterDecimal(
  neutralized: string,
  neutralizedHtml: string | null,
  neutralizedTailAfterZero: string,
  isPureThreeDigitExt: boolean,
): boolean {
  if (/\\[A-Za-z]+\*?\s*\{/u.test(neutralized)) {
    return true;
  }
  if (
    hasKatexSemanticMathClassWithOperands(neutralizedHtml) &&
    (/\\(?:left|right|[bB]ig{1,2}[lrm]?)(?![A-Za-z])/u.test(neutralized) || /\^/u.test(neutralized))
  ) {
    return true;
  }
  if (neutralizedTailAfterZero.length === 0) {
    return false;
  }
  if (hasKatexOperatorCommand(neutralizedTailAfterZero)) {
    return true;
  }
  if (/^\([^()]*[+\-=\\][^()]*\)/u.test(neutralizedTailAfterZero)) {
    return true;
  }
  if (
    isPureThreeDigitExt &&
    /^\\[A-Za-z]+/u.test(neutralizedTailAfterZero) &&
    hasKatexSemanticMathClassWithOperands(neutralizedHtml)
  ) {
    return true;
  }
  return false;
}

/**
 * Determine via KaTeX's own TeX atom spacing whether an explicit TeX binary
 * operator command (`\cdot`, `\times`, `\div`, `\pm`, `\oplus`, etc.) in
 * `expr` genuinely rendered as an active `mbin` atom (rather than incidental
 * ASCII filename hyphens or an initial directory segment like `C:\times\...`,
 * which TeX demotes to `mord`).
 */
function hasActiveTexBinaryOperator(expr: string, exprHtml: string | null): boolean {
  const baseBinCount = countKatexClassToken(exprHtml, "mbin");
  if (baseBinCount === 0) {
    return false;
  }
  TEX_COMMAND_TOKEN_PATTERN.lastIndex = 0;
  let match = TEX_COMMAND_TOKEN_PATTERN.exec(expr);
  while (match !== null) {
    const commandName = match[1]!;
    if (isKatexBinaryOperatorCommand(commandName)) {
      const replaced = `${expr.slice(0, match.index)}\\mathrel{=}${expr.slice(match.index + match[0].length)}`;
      const replacedHtml = renderKatexSafely(replaced);
      if (replacedHtml !== null && countKatexClassToken(replacedHtml, "mbin") < baseBinCount) {
        return true;
      }
    }
    match = TEX_COMMAND_TOKEN_PATTERN.exec(expr);
  }
  return false;
}

function isValidKatexExpression(source: string): boolean {
  return renderKatexSafely(source) !== null;
}

function hasUnmatchedTrailingParen(segment: string): boolean {
  if (!segment.endsWith(")")) {
    return false;
  }
  let balance = 0;
  for (let index = 0; index < segment.length; index += 1) {
    const ch = segment[index]!;
    if (ch === "(") {
      balance += 1;
    } else if (ch === ")") {
      balance -= 1;
    }
  }
  return balance < 0;
}

function isQualifiedFilenameSegmentExtension(
  rawSegment: string,
  segmentStart: number,
  precededByBackslash: boolean,
  fullCandidate: string,
): boolean {
  // Only strip leading wrapper/emphasis characters on the very first segment;
  // after `\` or `/`, characters such as `_` in `x\_2026.7z` are part of the
  // filename itself.
  let segment = rawSegment;
  let leadingStripped = 0;
  if (segmentStart === 0) {
    const stripped = segment.replace(/^["'([<{*_~>]+/u, "");
    leadingStripped = segment.length - stripped.length;
    segment = stripped;
  }
  for (let pass = 0; pass < 4; pass += 1) {
    const next = segment
      .replace(/["'\]}>*_~]+$/u, "")
      .replace(/[.,;:!?]+$/u, "")
      .replace(WINDOWS_FILENAME_LOCATION_SUFFIX_PATTERN, "");
    if (next !== segment) {
      segment = next;
      continue;
    }
    if (hasUnmatchedTrailingParen(segment)) {
      segment = segment.slice(0, -1);
      continue;
    }
    break;
  }
  const dotIndex = segment.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex >= segment.length - 1) {
    return false;
  }
  const stem = segment.slice(0, dotIndex);
  const ext = segment.slice(dotIndex + 1);
  if (stem.trim().length === 0 || stem !== stem.trim() || /[\r\n\\/:*?"<>|=^{}]/u.test(stem)) {
    return false;
  }
  if (WINDOWS_LETTER_EXTENSION_PATTERN.test(ext)) {
    return true;
  }
  if (!WINDOWS_NUMERIC_EXTENSION_PATTERN.test(ext)) {
    return false;
  }
  if (!/[A-Za-z_]/u.test(stem)) {
    return false;
  }

  // Only a stem ending in digits or a leading-decimal mathematical boundary
  // (`beta-.001`, `cdot.141`, `mapsto.001`) can collide with a compact TeX
  // decimal (`T:\alpha=\beta-1.001`, `T:\alpha=\beta-.001`, `x\cdot3.141`,
  // `T:\alpha=\left(\beta-1.001\right)`, `f:\alpha\mapsto3.141`, `x\to3.14x`).
  // Duplicate archive suffixes (`alpha-2026 (1).7z`) and dated/versioned stems
  // (`alpha-2026-01-01.7z`, `alpha-v2.7z`) are unambiguous filenames.
  if (WINDOWS_DATED_OR_VERSIONED_STEM_PATTERN.test(stem)) {
    return true;
  }
  const trailingDigitsMatch = /(\d+)$/u.exec(stem);
  const isLeadingDecimalBoundary =
    trailingDigitsMatch === null &&
    (/[+\-*,;=([]$/u.test(stem) || (precededByBackslash && /^[A-Za-z]+$/u.test(stem)));
  if (trailingDigitsMatch === null && !isLeadingDecimalBoundary) {
    return true;
  }

  const fullKatexExpr = fullCandidate.trim().replace(/^[A-Za-z]:\\/u, "\\");
  if (
    fullKatexExpr.length <= MAX_COMPACT_TEX_VALIDATION_LENGTH &&
    isValidKatexExpression(fullKatexExpr)
  ) {
    // Evaluate a structurally balanced expression by replacing only the
    // candidate decimal operand with `0` (preserving surrounding `\left(...\right)`,
    // groups, and trailing factors). Accept genuine operand-flanked relational/
    // structural KaTeX classes (`mrel`, `x-arrow`, `mfrac`, `sqrt`) or an active
    // TeX binary-operator command (`\cdot`, `\times`, `\div`, etc.) while
    // rejecting incidental ASCII filename hyphens and initial relation dirs
    // such as `C:\in\alpha-2026.7z`.
    const decimalStart =
      trailingDigitsMatch !== null
        ? segmentStart + leadingStripped + (stem.length - trailingDigitsMatch[1]!.length)
        : segmentStart + leadingStripped + dotIndex;
    const decimalEnd = segmentStart + leadingStripped + dotIndex + 1 + ext.length;
    const rawTailAfterDecimal = fullCandidate.slice(decimalEnd);
    const peeledLocationMatch = WINDOWS_LEADING_LOCATION_SUFFIX_PATTERN.exec(rawTailAfterDecimal);
    const locationBelongsToSegment =
      peeledLocationMatch !== null &&
      leadingStripped + dotIndex + 1 + ext.length + peeledLocationMatch[0].length <=
        rawSegment.length;
    // Exclude peeled Windows source-location suffixes (`:12`, `:12:3`, `(12, 3)`)
    // from the neutralized KaTeX expression so a Windows line/column colon never
    // supplies false `mrel` evidence (e.g. `C:\in\alpha-2026.7z:12:3`).
    const neutralizedTail = locationBelongsToSegment
      ? rawTailAfterDecimal.slice(peeledLocationMatch[0].length)
      : rawTailAfterDecimal;
    const neutralizedPrefix = fullCandidate
      .slice(0, decimalStart)
      .trimStart()
      .replace(/^[A-Za-z]:\\/u, "\\");
    const neutralized = `${neutralizedPrefix}0${neutralizedTail}`.trim();
    const neutralizedHtml = renderKatexSafely(neutralized);
    const isPureThreeDigitExt = WINDOWS_PURE_THREE_DIGIT_EXTENSION_PATTERN.test(ext);
    if (
      hasKatexRelationOrStructureWithOperands(neutralizedHtml) ||
      hasActiveTexBinaryOperator(neutralized, neutralizedHtml) ||
      hasMathematicalContinuationAfterDecimal(
        neutralized,
        neutralizedHtml,
        neutralizedTail.trim(),
        isPureThreeDigitExt,
      )
    ) {
      return false;
    }
    if (isPureThreeDigitExt) {
      if (WINDOWS_SINGLE_VAR_MINUS_DIGITS_STEM_PATTERN.test(stem)) {
        return false;
      }
      const opBeforeDigits = fullCandidate.slice(0, decimalStart).trimEnd().slice(-1);
      const backslashCount = (fullCandidate.match(/\\/gu) ?? []).length;
      if (opBeforeDigits === "+" && backslashCount <= 1) {
        return false;
      }
    }
  }
  return true;
}

function hasQualifiedWindowsFileExtension(text: string): boolean {
  let cursor = 0;
  let precededByBackslash = false;
  while (cursor < text.length) {
    while (cursor < text.length && (text[cursor] === "\\" || text[cursor] === "/")) {
      precededByBackslash = text[cursor] === "\\";
      cursor += 1;
    }
    if (cursor >= text.length) {
      break;
    }
    const start = cursor;
    while (cursor < text.length && text[cursor] !== "\\" && text[cursor] !== "/") {
      cursor += 1;
    }
    const segment = text.slice(start, cursor);
    if (
      segment.includes(".") &&
      isQualifiedFilenameSegmentExtension(segment, start, precededByBackslash, text)
    ) {
      return true;
    }
    precededByBackslash = false;
  }
  return false;
}

function isPlausibleRelativeWindowsPath(
  candidate: string,
  oneCharPrefix: boolean,
  isInline = false,
): boolean {
  const firstSlash = candidate.indexOf("\\");
  if (firstSlash <= 0) {
    return false;
  }
  const hasFileExtension =
    hasQualifiedWindowsFileExtension(candidate) || WINDOWS_DOTFILE_SEGMENT_PATTERN.test(candidate);
  const hasEscapedGroupSegment = WINDOWS_ESCAPED_GROUP_SEGMENT_PATTERN.test(candidate);
  const afterFirstSlash = candidate.slice(firstSlash + 1);
  const isSingleSegment = !afterFirstSlash.includes("\\");
  if (
    isInline &&
    isSingleSegment &&
    !hasFileExtension &&
    !hasEscapedGroupSegment &&
    !candidate.endsWith("\\")
  ) {
    return false;
  }
  if (!hasFileExtension && !hasEscapedGroupSegment) {
    if (TEX_SPACING_COMMAND_PATTERN.test(candidate) || /[{}]/u.test(candidate)) {
      return false;
    }
    const candidateHtml = renderKatexSafely(candidate);
    if (
      hasKatexRelationOrStructureWithOperands(candidateHtml) ||
      hasActiveTexBinaryOperator(candidate, candidateHtml)
    ) {
      return false;
    }
    if (oneCharPrefix) {
      // One-character relative roots (`x\...`) collide with compact TeX like
      // `x\to\infty` and `x\in\mathbb{R}`. Require positive filesystem evidence
      // (a file extension, escaped Windows group segment, trailing backslash, or
      // non-TeX directory characters like digits/underscores/hyphens).
      const segments = candidate.split("\\").slice(1);
      const hasFilesystemSegmentCue =
        candidate.endsWith("\\") || segments.some((segment) => /[0-9_.-]/u.test(segment));
      if (!hasFilesystemSegmentCue) {
        return false;
      }
    }
  } else if (!hasFileExtension && TEX_SPACING_COMMAND_PATTERN.test(candidate)) {
    return false;
  }
  const prefix = candidate
    .slice(0, firstSlash)
    .replace(/^["'(<{]+/u, "")
    .toLowerCase();
  if (
    STANDALONE_MATH_FUNCTION_PREFIXES.has(prefix) &&
    isSingleSegment &&
    !hasFileExtension &&
    !afterFirstSlash.includes("_") &&
    !afterFirstSlash.includes(".") &&
    isValidKatexExpression(`\\${afterFirstSlash}`)
  ) {
    return false;
  }
  return true;
}

function isCompactTexColonNotation(afterDriveBackslash: string, fullLine: string): boolean {
  const trimmedLine = fullLine.trim();
  if (
    trimmedLine.length > MAX_COMPACT_TEX_VALIDATION_LENGTH ||
    hasQualifiedWindowsFileExtension(trimmedLine) ||
    trimmedLine.includes("\\\\")
  ) {
    return false;
  }
  // Render the expression AFTER `X:` with HTML-only output so neither the drive
  // colon nor echoed MathML `<annotation>` source text can manufacture
  // mathematical structure; require an operand-flanked KaTeX semantic HTML class.
  const expressionHtml = renderKatexSafely(`\\${afterDriveBackslash}`);
  if (!hasKatexSemanticMathClassWithOperands(expressionHtml)) {
    return false;
  }
  return isValidKatexExpression(trimmedLine);
}

function startsWithAdjacentMathDelimiter(text: string, index: number): boolean {
  let cursor = index;
  while (
    cursor < text.length &&
    (text[cursor] === "(" ||
      text[cursor] === "[" ||
      text[cursor] === '"' ||
      text[cursor] === "'" ||
      text[cursor] === "*" ||
      text[cursor] === "_" ||
      text[cursor] === "~")
  ) {
    cursor += 1;
  }
  if (cursor >= text.length) {
    return false;
  }
  const ch = text[cursor]!;
  if (ch === "$") {
    return true;
  }
  if (ch === "\\" && cursor + 1 < text.length) {
    const next = text[cursor + 1]!;
    return next === "(" || next === "[";
  }
  return false;
}

function hasAdjacentMathDelimiter(trimmedLine: string): boolean {
  if (startsWithAdjacentMathDelimiter(trimmedLine, 0)) {
    return true;
  }
  for (let index = 0; index < trimmedLine.length - 1; index += 1) {
    if (
      /\s/u.test(trimmedLine[index]!) &&
      startsWithAdjacentMathDelimiter(trimmedLine, index + 1)
    ) {
      return true;
    }
  }
  return false;
}

function isStandaloneCompactTexColonLine(trimmedLine: string): boolean {
  const driveMatch = WINDOWS_BACKSLASH_DRIVE_CANDIDATE_PATTERN.exec(trimmedLine);
  return (
    driveMatch !== null &&
    driveMatch.index === 0 &&
    isCompactTexColonNotation(driveMatch[2] ?? "", trimmedLine)
  );
}

function isStandaloneWindowsFilesystemPathLine(
  trimmedLine: string,
  options?: { readonly allowSpacesInRelativePath?: boolean },
): boolean {
  if (trimmedLine.length === 0 || trimmedLine.includes("`")) {
    return false;
  }
  if (MARKDOWN_STRUCTURAL_LINE_PATTERN.test(trimmedLine)) {
    return false;
  }
  const first = trimmedLine[0];
  if (first === '"' || first === "'") {
    const closeIndex = trimmedLine.indexOf(first, 1);
    if (closeIndex !== trimmedLine.length - 1) {
      return false;
    }
    const inner = trimmedLine.slice(1, closeIndex).trim();
    return (
      inner.length > 0 &&
      isStandaloneWindowsFilesystemPathLine(inner, { allowSpacesInRelativePath: true })
    );
  }
  // Never treat a path-first line followed by an adjacent math delimiter
  // (`C:\tmp\(test\) \(x + 1\)`, `C:\src\app.ts \[x+1\]`, `C:\src\app.ts (\(x + 1\))`)
  // or inline Markdown structure (links, emphasis, HTML entities) as a single
  // whole-line path; let the narrow inline path protector isolate only the path span.
  if (
    hasAdjacentMathDelimiter(trimmedLine) ||
    WINDOWS_NON_STANDALONE_MARKDOWN_PATTERN.test(trimmedLine)
  ) {
    return false;
  }
  if (WINDOWS_STANDALONE_DRIVE_LINE_PATTERN.test(trimmedLine)) {
    return !isStandaloneCompactTexColonLine(trimmedLine);
  }
  if (WINDOWS_UNC_LINE_PATTERN.test(trimmedLine)) {
    return true;
  }
  if (WINDOWS_DOT_RELATIVE_LINE_PATTERN.test(trimmedLine)) {
    return true;
  }
  if (
    options?.allowSpacesInRelativePath &&
    WINDOWS_DOT_RELATIVE_SPACED_LINE_PATTERN.test(trimmedLine)
  ) {
    return true;
  }
  const relativeMatch = WINDOWS_PURE_RELATIVE_PATH_LINE_PATTERN.exec(trimmedLine);
  if (relativeMatch) {
    const root = relativeMatch[1] ?? "";
    return isPlausibleRelativeWindowsPath(trimmedLine, root.length === 1);
  }
  if (options?.allowSpacesInRelativePath) {
    const spacedMatch = WINDOWS_SPACED_RELATIVE_PATH_LINE_PATTERN.exec(trimmedLine);
    if (spacedMatch) {
      const root = spacedMatch[1] ?? "";
      const hasPositiveFilesystemCue =
        hasQualifiedWindowsFileExtension(trimmedLine) ||
        WINDOWS_DOTFILE_SEGMENT_PATTERN.test(trimmedLine) ||
        WINDOWS_ESCAPED_GROUP_SEGMENT_PATTERN.test(trimmedLine) ||
        trimmedLine.endsWith("\\");
      if (
        hasPositiveFilesystemCue &&
        isPlausibleRelativeWindowsPath(trimmedLine, root.length === 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

function looksLikeWindowsFilesystemPath(line: string): boolean {
  if (isStandaloneWindowsFilesystemPathLine(line)) {
    return true;
  }
  if (WINDOWS_FORWARD_DRIVE_PATH_PATTERN.test(line)) {
    return true;
  }
  const driveMatch = WINDOWS_BACKSLASH_DRIVE_CANDIDATE_PATTERN.exec(line);
  if (driveMatch && !isCompactTexColonNotation(driveMatch[2] ?? "", line)) {
    return true;
  }
  return (
    WINDOWS_DOT_RELATIVE_PATH_PATTERN.test(line) || WINDOWS_RELATIVE_FILE_PATH_PATTERN.test(line)
  );
}

const INLINE_WINDOWS_PATH_START_PATTERN =
  /(^|[\s"'([<{*_~>])((?:[A-Za-z]:\\|\\\\[^\s\\/:*?"<>|{}]+\\|\.\.?\\|[\p{L}\p{N}._-]+\\[^\s\\"'`<>|*=^]+))/gu;
const WINDOWS_PATH_STOP_CHAR_PATTERN = /[\s"'`<>|*]/u;

function matchSourceLocationContinuationLength(
  text: string,
  cursor: number,
  lineEnd: number,
  currentCandidate: string,
): number {
  if (!OPEN_SOURCE_LOCATION_AT_SPACE_PATTERN.test(currentCandidate)) {
    return 0;
  }
  const match = SOURCE_LOCATION_CONTINUATION_PATTERN.exec(text.slice(cursor, lineEnd));
  return match ? match[0].length : 0;
}

function matchWindowsPathSpaceContinuationLength(
  text: string,
  spaceIndex: number,
  lineEnd: number,
  currentCandidate: string,
): number {
  if (text[spaceIndex] !== " ") {
    return 0;
  }
  if (/[.,;:!?]$/u.test(currentCandidate)) {
    return 0;
  }
  let firstSpaceRunEnd = spaceIndex + 1;
  while (firstSpaceRunEnd < lineEnd && text[firstSpaceRunEnd] === " ") {
    firstSpaceRunEnd += 1;
  }
  if (firstSpaceRunEnd >= lineEnd) {
    return 0;
  }
  const firstSpaceRunLength = firstSpaceRunEnd - spaceIndex;

  const firstSlash = currentCandidate.indexOf("\\");
  const root = firstSlash > 0 ? currentCandidate.slice(0, firstSlash).toLowerCase() : "";
  const afterFirstSlash = firstSlash >= 0 ? currentCandidate.slice(firstSlash + 1) : "";
  const isOneCharTexCommand =
    root.length === 1 &&
    !afterFirstSlash.includes("\\") &&
    /^[A-Za-z]+$/u.test(afterFirstSlash) &&
    isValidKatexExpression(`\\${afterFirstSlash}`);
  const alreadyHasExtension = hasQualifiedWindowsFileExtension(currentCandidate);
  // Only suppress bounded extension lookahead when the incomplete prefix
  // already carries genuine relational/structural TeX evidence or an active
  // TeX binary-operator command; incidental ASCII hyphens in filenames
  // (`src\_my-new file.cpp`, `my-app\_my long report.ts`) must still look ahead.
  const prefixHtml = alreadyHasExtension ? null : renderKatexSafely(currentCandidate);
  const prefixLooksLikeTexMath =
    prefixHtml !== null &&
    (hasKatexRelationOrStructureWithOperands(prefixHtml) ||
      hasActiveTexBinaryOperator(currentCandidate, prefixHtml));
  const canLookAheadForExtension =
    !alreadyHasExtension &&
    !STANDALONE_MATH_FUNCTION_PREFIXES.has(root) &&
    !isOneCharTexCommand &&
    !prefixLooksLikeTexMath;
  const maxLookaheadWords = alreadyHasExtension ? 1 : MAX_INLINE_PATH_SPACE_LOOKAHEAD_WORDS;

  let cursor = firstSpaceRunEnd;
  for (let wordIndex = 0; wordIndex < maxLookaheadWords; wordIndex += 1) {
    if (cursor >= lineEnd || /\s/u.test(text[cursor]!)) {
      return 0;
    }
    // Never absorb an adjacent LaTeX inline/display or dollar math delimiter
    // (including parenthesized or bracketed wrappers like `(\(x + 1\))`), a new
    // drive/UNC path, or a Markdown link.
    if (startsWithAdjacentMathDelimiter(text, cursor)) {
      return 0;
    }
    const rest = text.slice(cursor, lineEnd);
    if (/^(?:[A-Za-z]:\\|\\\\|\[[^\]]*\]\()/u.test(rest)) {
      return 0;
    }
    const wordStart = cursor;
    while (cursor < lineEnd && !WINDOWS_PATH_STOP_CHAR_PATTERN.test(text[cursor]!)) {
      if (text[cursor] === "]" && cursor + 1 < lineEnd && text[cursor + 1] === "(") {
        return 0;
      }
      if (text[cursor] === "\\") {
        return firstSpaceRunLength;
      }
      cursor += 1;
    }
    if (cursor === wordStart) {
      return 0;
    }
    let word = text.slice(wordStart, cursor);
    if (cursor < lineEnd) {
      const locationContinuationLength = matchSourceLocationContinuationLength(
        text,
        cursor,
        lineEnd,
        word,
      );
      if (locationContinuationLength > 0) {
        cursor += locationContinuationLength;
        word = text.slice(wordStart, cursor);
      }
    }
    if (canLookAheadForExtension && word.includes(".")) {
      const extended = `${currentCandidate}${text.slice(spaceIndex, cursor)}`;
      const lastSlash = extended.lastIndexOf("\\");
      if (
        lastSlash >= 0 &&
        isQualifiedFilenameSegmentExtension(
          extended.slice(lastSlash + 1),
          lastSlash + 1,
          true,
          extended,
        )
      ) {
        return firstSpaceRunLength;
      }
    }
    if (
      cursor >= lineEnd ||
      text[cursor] !== " " ||
      /[.,;:!?]$/u.test(word) ||
      (wordIndex > 0 && /^[_~]/u.test(word)) ||
      /[_~]$/u.test(word)
    ) {
      return 0;
    }
    while (cursor < lineEnd && text[cursor] === " ") {
      cursor += 1;
    }
  }
  return 0;
}

function findWindowsPathSpanEnd(text: string, start: number, lineEnd: number): number {
  let cursor = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (cursor < lineEnd) {
    const ch = text[cursor]!;
    if (WINDOWS_PATH_STOP_CHAR_PATTERN.test(ch)) {
      const locationContinuationLength = matchSourceLocationContinuationLength(
        text,
        cursor,
        lineEnd,
        text.slice(start, cursor),
      );
      if (locationContinuationLength > 0) {
        cursor += locationContinuationLength;
        if (parenDepth > 0) {
          parenDepth -= 1;
        }
        continue;
      }
      const spaceContinuationLength = matchWindowsPathSpaceContinuationLength(
        text,
        cursor,
        lineEnd,
        text.slice(start, cursor),
      );
      if (spaceContinuationLength > 0) {
        cursor += spaceContinuationLength;
        continue;
      }
      break;
    }
    if (ch === "\\" && cursor + 1 < lineEnd) {
      const next = text[cursor + 1]!;
      if (next === ")" && parenDepth === 0) break;
      if (next === "]" && bracketDepth === 0) break;
      if (next === "(") {
        parenDepth += 1;
        cursor += 2;
        continue;
      }
      if (next === ")") {
        parenDepth -= 1;
        cursor += 2;
        continue;
      }
      if (next === "[") {
        bracketDepth += 1;
        cursor += 2;
        continue;
      }
      if (next === "]") {
        bracketDepth -= 1;
        cursor += 2;
        continue;
      }
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    cursor += 1;
  }
  return cursor;
}

function trimMatchingTrailingEmphasis(
  text: string,
  lineStart: number,
  absStart: number,
  absEnd: number,
): number {
  let probeEnd = absEnd;
  while (probeEnd > absStart && /[.,;:!?]/u.test(text[probeEnd - 1]!)) {
    probeEnd -= 1;
  }
  for (const delimiter of ["__", "~~", "_", "~"] as const) {
    const length = delimiter.length;
    if (
      absStart - lineStart >= length &&
      probeEnd - absStart > length &&
      text.slice(absStart - length, absStart) === delimiter &&
      text.slice(probeEnd - length, probeEnd) === delimiter
    ) {
      const beforeDelimiter =
        absStart - length > lineStart ? text[absStart - length - 1] : undefined;
      if (beforeDelimiter === undefined || /[\s"'([<{*_~]/u.test(beforeDelimiter)) {
        return probeEnd - length;
      }
    }
  }
  return absEnd;
}

const INLINE_EMPHASIS_DELIMITERS = ["**", "__", "~~", "*", "_"] as const;

function findClosingInlineEmphasisDelimiter(
  line: string,
  delimiter: (typeof INLINE_EMPHASIS_DELIMITERS)[number],
  contentStart: number,
): number {
  if (delimiter !== "_") {
    return line.indexOf(delimiter, contentStart);
  }
  let searchFrom = contentStart;
  while (searchFrom < line.length) {
    const closeIndex = line.indexOf("_", searchFrom);
    if (closeIndex < 0) {
      return -1;
    }
    const prev = closeIndex > 0 ? line[closeIndex - 1] : undefined;
    const next = closeIndex + 1 < line.length ? line[closeIndex + 1] : undefined;
    if (prev !== "\\" && (next === undefined || /[\s"'.,;:!?)\]}>]/u.test(next))) {
      return closeIndex;
    }
    searchFrom = closeIndex + 1;
  }
  return -1;
}

function collectInlineWindowsPathSpansInLine(
  text: string,
  lineStart: number,
  lineEnd: number,
  spans: Array<SourceRange>,
): void {
  const line = text.slice(lineStart, lineEnd);
  const delimitedSpans: Array<SourceRange> = [];
  let cursor = 0;
  while (cursor < line.length) {
    const ch = line[cursor]!;
    if (ch === '"' || ch === "'") {
      const closeIndex = line.indexOf(ch, cursor + 1);
      if (closeIndex > cursor + 1) {
        const inner = line.slice(cursor + 1, closeIndex).trim();
        if (
          inner.includes("\\") &&
          isStandaloneWindowsFilesystemPathLine(inner, { allowSpacesInRelativePath: true })
        ) {
          delimitedSpans.push({ start: lineStart + cursor, end: lineStart + closeIndex + 1 });
          cursor = closeIndex + 1;
          continue;
        }
      }
    }
    let matchedEmphasis = false;
    for (const delimiter of INLINE_EMPHASIS_DELIMITERS) {
      if (!line.startsWith(delimiter, cursor)) {
        continue;
      }
      const before = cursor > 0 ? line[cursor - 1] : undefined;
      if (before !== undefined && !/[\s"'([<{>]/u.test(before)) {
        continue;
      }
      const contentStart = cursor + delimiter.length;
      const closeIndex = findClosingInlineEmphasisDelimiter(line, delimiter, contentStart);
      if (closeIndex <= contentStart) {
        continue;
      }
      const rawInner = line.slice(contentStart, closeIndex);
      if (rawInner.includes("`") || !rawInner.includes("\\")) {
        continue;
      }
      const trimmedInner = rawInner.trim();
      if (
        isStandaloneWindowsFilesystemPathLine(trimmedInner, { allowSpacesInRelativePath: true })
      ) {
        delimitedSpans.push({
          start: lineStart + contentStart,
          end: lineStart + closeIndex,
        });
        cursor = closeIndex + delimiter.length;
        matchedEmphasis = true;
        break;
      }
    }
    if (matchedEmphasis) {
      continue;
    }
    cursor += 1;
  }

  const unquotedSpans: Array<SourceRange> = [];
  INLINE_WINDOWS_PATH_START_PATTERN.lastIndex = 0;
  let match = INLINE_WINDOWS_PATH_START_PATTERN.exec(line);
  while (match !== null) {
    const boundary = match[1] ?? "";
    const relStart = match.index + boundary.length;
    const absStart = lineStart + relStart;
    const rawEnd = findWindowsPathSpanEnd(text, absStart, lineEnd);
    const absEnd = trimMatchingTrailingEmphasis(text, lineStart, absStart, rawEnd);
    const candidate = text.slice(absStart, absEnd);
    const isDrive = /^[A-Za-z]:\\/u.test(candidate.slice(0, 3));
    const isUnc = candidate.startsWith("\\\\");
    const isDotRelative = /^\.\.?\\/u.test(candidate);
    if (isDrive && isCompactTexColonNotation(candidate.slice(3), candidate)) {
      match = INLINE_WINDOWS_PATH_START_PATTERN.exec(line);
      continue;
    }
    if (!isDrive && !isUnc && !isDotRelative) {
      const firstBackslash = candidate.indexOf("\\");
      if (!isPlausibleRelativeWindowsPath(candidate, firstBackslash === 1, true)) {
        match = INLINE_WINDOWS_PATH_START_PATTERN.exec(line);
        continue;
      }
    }
    const isUnsafeUncMath = isUnc && /[{}]/u.test(candidate);
    const overlapsDelimited = delimitedSpans.some(
      (existing) => existing.start < absEnd && existing.end > absStart,
    );
    const previousUnquoted = unquotedSpans.at(-1);
    if (
      !isUnsafeUncMath &&
      !overlapsDelimited &&
      absEnd > absStart &&
      (!previousUnquoted || absStart >= previousUnquoted.end)
    ) {
      unquotedSpans.push({ start: absStart, end: absEnd });
      INLINE_WINDOWS_PATH_START_PATTERN.lastIndex = absEnd - lineStart;
    }
    match = INLINE_WINDOWS_PATH_START_PATTERN.exec(line);
  }

  const merged = [...delimitedSpans, ...unquotedSpans].toSorted(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  for (const span of merged) {
    const previous = spans.at(-1);
    if (!previous || span.start >= previous.end) {
      spans.push(span);
    }
  }
}

function collectWindowsPathSpans(text: string): ReadonlyArray<SourceRange> {
  if (!text.includes("\\")) {
    return [];
  }
  const closedDisplayRanges = findClosedDollarDisplayRanges(text);
  let displayRangeIndex = 0;
  const spans: Array<SourceRange> = [];

  let lineStart = 0;
  while (lineStart <= text.length) {
    const nextNewline = text.indexOf("\n", lineStart);
    const rawLineEnd = nextNewline < 0 ? text.length : nextNewline;
    const lineEnd =
      rawLineEnd > lineStart && text[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;

    while (displayRangeIndex < closedDisplayRanges.length) {
      const range = closedDisplayRanges[displayRangeIndex];
      if (!range || range.end > lineStart) break;
      displayRangeIndex += 1;
    }
    const activeDisplay = closedDisplayRanges[displayRangeIndex];
    const overlapsDisplay =
      activeDisplay !== undefined &&
      activeDisplay.start < rawLineEnd &&
      activeDisplay.end > lineStart;

    if (!overlapsDisplay && lineEnd > lineStart) {
      const rawLine = text.slice(lineStart, lineEnd);
      if (rawLine.includes("\\")) {
        const trimmed = rawLine.trim();
        if (trimmed.startsWith("$$") || trimmed.endsWith("$$")) {
          // Explicit display-math lines are never Windows filesystem paths.
        } else if (isStandaloneWindowsFilesystemPathLine(trimmed)) {
          const leadingSpaces = rawLine.indexOf(trimmed);
          spans.push({
            start: lineStart + leadingSpaces,
            end: lineStart + leadingSpaces + trimmed.length,
          });
        } else if (!isStandaloneCompactTexColonLine(trimmed)) {
          const lineSpans: Array<SourceRange> = [];
          collectInlineWindowsPathSpansInLine(text, lineStart, lineEnd, lineSpans);
          lineSpans.sort((left, right) => left.start - right.start);
          for (const span of lineSpans) {
            const previous = spans.at(-1);
            if (!previous || span.start >= previous.end) {
              spans.push(span);
            }
          }
        }
      }
    }

    if (nextNewline < 0) break;
    lineStart = nextNewline + 1;
  }

  return spans;
}

function transformOutsideWindowsPathSpans(
  text: string,
  transform: (masked: string) => string,
): string {
  const spans = collectWindowsPathSpans(text);
  if (spans.length === 0) {
    return transform(text);
  }

  const markerPrefix = allocateCodeMarkerPrefix(text);
  const originals: string[] = [];
  const pieces: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    pieces.push(text.slice(cursor, span.start), `${markerPrefix}${originals.length}END`);
    originals.push(text.slice(span.start, span.end));
    cursor = span.end;
  }
  pieces.push(text.slice(cursor));
  return restorePlaceholders(transform(pieces.join("")), markerPrefix, originals);
}

interface RemarkWindowsPathNode {
  readonly type: string;
  value?: string;
  readonly children?: ReadonlyArray<RemarkWindowsPathNode>;
  readonly position?: {
    readonly start: { readonly offset?: number };
    readonly end: { readonly offset?: number };
  };
}

const SKIP_WINDOWS_PATH_AST_TYPES = new Set([
  "code",
  "inlineCode",
  "math",
  "inlineMath",
  "html",
  "yaml",
  "toml",
  "definition",
]);

function subtractSourceRanges(
  spans: ReadonlyArray<SourceRange>,
  exclusions: ReadonlyArray<SourceRange>,
): ReadonlyArray<SourceRange> {
  if (exclusions.length === 0) {
    return spans;
  }
  const sortedExclusions = exclusions.toSorted(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  const remaining: Array<SourceRange> = [];
  for (const span of spans) {
    let cursor = span.start;
    for (const exclusion of sortedExclusions) {
      if (exclusion.end <= cursor) {
        continue;
      }
      if (exclusion.start >= span.end) {
        break;
      }
      if (exclusion.start > cursor) {
        remaining.push({ start: cursor, end: exclusion.start });
      }
      cursor = Math.max(cursor, exclusion.end);
      if (cursor >= span.end) {
        break;
      }
    }
    if (cursor < span.end) {
      remaining.push({ start: cursor, end: span.end });
    }
  }
  return remaining;
}

function restoreWindowsPathEscapesInTextLine(
  rawLine: string,
  lineOffset: number,
  parsedLine: string,
  overlappingSpans: ReadonlyArray<SourceRange>,
): string {
  const normalizedRaw = rawLine.replaceAll("\r\n", "\n");
  if (decodeString(normalizedRaw) !== parsedLine) {
    return parsedLine;
  }
  const pieces: string[] = [];
  let cursor = 0;
  for (const span of overlappingSpans) {
    const relStart = Math.max(0, span.start - lineOffset);
    const relEnd = Math.min(normalizedRaw.length, span.end - lineOffset);
    if (relEnd <= relStart || relStart < cursor) {
      continue;
    }
    if (relStart > cursor) {
      pieces.push(decodeString(normalizedRaw.slice(cursor, relStart)));
    }
    // Preserve literal Windows backslashes inside the path span while keeping
    // ordinary Markdown HTML-entity decoding intact (`&amp;` -> `&`).
    pieces.push(decodeString(normalizedRaw.slice(relStart, relEnd).replaceAll("\\", "&#92;")));
    cursor = relEnd;
  }
  if (cursor < normalizedRaw.length) {
    pieces.push(decodeString(normalizedRaw.slice(cursor)));
  }
  return pieces.join("");
}

// CommonMark continuation lines inside arbitrarily nested lists and blockquotes
// may carry any sequence of list indentation spaces/tabs interleaved with `>`
// quote markers before the decoded text body (`10. > ...`, `- item\n  - > ...`,
// `> 10. > ...`). Exact `decodeString` equality against the AST text line
// prevents stripping any literal body character.
const CONTINUATION_CONTAINER_PREFIX_PATTERN = /^[ \t>]*/u;

function resolveContinuationRawAlignment(
  rawLine: string,
  parsedLine: string,
  allowContainerPrefix: boolean,
): { readonly prefixLength: number; readonly rawBody: string } | null {
  const tryBody = (prefixLength: number): string | null => {
    const sliced = rawLine.slice(prefixLength);
    if (decodeString(sliced) === parsedLine) {
      return sliced;
    }
    const trimmedTrailingSpaces = sliced.replace(/[ \t]+$/u, "");
    if (
      trimmedTrailingSpaces.length < sliced.length &&
      decodeString(trimmedTrailingSpaces) === parsedLine
    ) {
      return trimmedTrailingSpaces;
    }
    return null;
  };

  const direct = tryBody(0);
  if (direct !== null) {
    return { prefixLength: 0, rawBody: direct };
  }
  if (!allowContainerPrefix) {
    return null;
  }
  const match = CONTINUATION_CONTAINER_PREFIX_PATTERN.exec(rawLine);
  if (!match || match[0].length === 0) {
    return null;
  }
  for (let prefixLength = match[0].length; prefixLength >= 1; prefixLength -= 1) {
    const body = tryBody(prefixLength);
    if (body !== null) {
      return { prefixLength, rawBody: body };
    }
  }
  return null;
}

/**
 * Preserve literal Windows backslashes inside identified prose path spans
 * through Markdown parsing (so `C:\tmp\(test\)`, `C:\work\src\[id\]\file.ts`,
 * and `\\files\Team Docs\alpha` do not lose separators to Markdown escapes)
 * while keeping canonical message source untouched.
 */
export function remarkPreserveWindowsPaths() {
  return (tree: RemarkWindowsPathNode, file: { readonly value: unknown }): void => {
    const source = String(file.value);
    if (!source.includes("\\")) {
      return;
    }
    const rawSpans = collectWindowsPathSpans(source);
    if (rawSpans.length === 0) {
      return;
    }
    const protectedRanges = [
      ...filterCodeSpansOutsideClosedDisplayMath(source, collectMarkdownCodeNodes(source)),
      ...extractMarkdownLinkDestinations(source),
    ];
    const spans = subtractSourceRanges(rawSpans, protectedRanges);
    if (spans.length === 0) {
      return;
    }

    const pending: RemarkWindowsPathNode[] = [tree];
    while (pending.length > 0) {
      const node = pending.pop();
      if (!node || SKIP_WINDOWS_PATH_AST_TYPES.has(node.type)) {
        continue;
      }
      if (node.children) {
        for (const child of node.children) {
          pending.push(child);
        }
      }
      if (node.type !== "text" || typeof node.value !== "string") {
        continue;
      }
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined || end <= start) {
        continue;
      }
      const overlapping = spans.filter((span) => span.start < end && span.end > start);
      if (overlapping.length === 0) {
        continue;
      }
      const rawSlice = source.slice(start, end);
      if (!rawSlice.includes("\n")) {
        node.value = restoreWindowsPathEscapesInTextLine(rawSlice, start, node.value, overlapping);
        continue;
      }
      const rawLines = rawSlice.split("\n");
      const valueLines = node.value.split("\n");
      if (rawLines.length !== valueLines.length) {
        continue;
      }
      let lineCursor = start;
      const nextLines = rawLines.map((rawSegment, index) => {
        const cleanRaw = rawSegment.endsWith("\r") ? rawSegment.slice(0, -1) : rawSegment;
        const valueLine = valueLines[index]!;
        const valueHadCarriageReturn = valueLine.endsWith("\r");
        const cleanValue = valueHadCarriageReturn ? valueLine.slice(0, -1) : valueLine;
        const lineStartOffset = lineCursor;
        const lineEndOffset = lineStartOffset + cleanRaw.length;
        lineCursor += rawSegment.length + 1;
        const lineOverlapping = overlapping.filter(
          (span) => span.start < lineEndOffset && span.end > lineStartOffset,
        );
        if (lineOverlapping.length === 0) {
          return valueLine;
        }
        const alignment = resolveContinuationRawAlignment(cleanRaw, cleanValue, index > 0);
        if (alignment === null) {
          return valueLine;
        }
        const restored = restoreWindowsPathEscapesInTextLine(
          alignment.rawBody,
          lineStartOffset + alignment.prefixLength,
          cleanValue,
          lineOverlapping,
        );
        return valueHadCarriageReturn ? `${restored}\r` : restored;
      });
      node.value = nextLines.join("\n");
    }
  };
}

function isStandaloneMathLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.includes("`")) return false;
  if (findNextUnescapedDelimiter(trimmed, "$", 0, trimmed.length) >= 0) return false;
  if (MARKDOWN_STRUCTURAL_LINE_PATTERN.test(trimmed)) return false;
  if (looksLikeWindowsFilesystemPath(trimmed)) return false;
  const isCompactColon = isStandaloneCompactTexColonLine(trimmed);
  const hasKnownTexSignal =
    isCompactColon ||
    TEX_COMMAND_PATTERN.test(trimmed) ||
    TEX_OPERATOR_PATTERN.test(trimmed) ||
    (trimmed.includes("\\") && hasKatexSemanticMathClass(renderKatexSafely(trimmed)));
  if (!hasKnownTexSignal) return false;

  const proseProbe = removeTexSyntaxForProseCheck(trimmed);
  const longWords = proseProbe.match(LONG_PROSE_WORD_PATTERN) ?? [];
  return longWords.length <= 1;
}

function normalizeStandaloneMathParagraphs(text: string, markerPrefix: string | null): string {
  const closedDisplayRanges = findClosedDollarDisplayRanges(text);
  let displayRangeIndex = 0;
  let offset = 0;

  return text
    .split(/((?:\r?\n){2,})/)
    .map((segment) => {
      const segmentStart = offset;
      const segmentEnd = offset + segment.length;
      offset = segmentEnd;

      if (/^(?:\r?\n){2,}$/.test(segment)) return segment;

      while (displayRangeIndex < closedDisplayRanges.length) {
        const range = closedDisplayRanges[displayRangeIndex];
        if (!range || range.end > segmentStart) break;
        displayRangeIndex += 1;
      }
      const activeDisplay = closedDisplayRanges[displayRangeIndex];
      if (activeDisplay && activeDisplay.start < segmentEnd && activeDisplay.end > segmentStart) {
        return segment;
      }

      if (markerPrefix !== null && segment.includes(markerPrefix)) return segment;
      const trimmed = segment.trim();
      if (trimmed.length === 0) return segment;
      if (trimmed.startsWith("$$") || trimmed.endsWith("$$")) return segment;
      const lines = trimmed.split(/\r?\n/);
      if (!lines.every(isStandaloneMathLine)) return segment;
      const eol = segment.includes("\r\n") ? "\r\n" : "\n";
      return `$$${eol}${trimmed}${eol}$$`;
    })
    .join("");
}

function isEscapedCharacter(text: string, index: number): boolean {
  let precedingBackslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor -= 1) {
    precedingBackslashes += 1;
  }
  return precedingBackslashes % 2 === 1;
}

function characterRunLength(text: string, index: number, character: string): number {
  let cursor = index;
  while (cursor < text.length && text[cursor] === character) {
    cursor += 1;
  }
  return cursor - index;
}

function findClosingDollarDelimiter(
  text: string,
  start: number,
  limit: number,
  delimiterLength: number,
): number | null {
  for (let cursor = start; cursor < limit;) {
    const delimiterIndex = text.indexOf("$", cursor);
    if (delimiterIndex < 0 || delimiterIndex >= limit) return null;

    const runLength = Math.min(
      characterRunLength(text, delimiterIndex, "$"),
      limit - delimiterIndex,
    );
    if (runLength === delimiterLength && !isEscapedCharacter(text, delimiterIndex)) {
      return delimiterIndex;
    }

    cursor = delimiterIndex + runLength;
  }

  return null;
}

function findClosingTexBrace(tex: string, openingBraceIndex: number): number | null {
  let depth = 0;
  let escaped = false;

  for (let cursor = openingBraceIndex; cursor < tex.length; cursor += 1) {
    const character = tex[cursor];
    if (escaped) {
      escaped = false;
      continue;
    }

    if (character === "\\") {
      escaped = true;
      continue;
    }

    if (character === "{") {
      depth += 1;
      continue;
    }

    if (character === "}") {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }

  return null;
}

function escapeTextttLiteralUnderscores(tex: string): string {
  const command = "\\texttt{";
  const output: string[] = [];
  let cursor = 0;

  while (cursor < tex.length) {
    const commandIndex = tex.indexOf(command, cursor);
    if (commandIndex < 0) {
      output.push(tex.slice(cursor));
      break;
    }

    // An odd preceding backslash count means this is literal `\texttt`, not a
    // TeX command. Advancing through the command's first slash also guarantees
    // progress without changing provider-authored text.
    if (isEscapedCharacter(tex, commandIndex)) {
      output.push(tex.slice(cursor, commandIndex + 1));
      cursor = commandIndex + 1;
      continue;
    }

    const openingBraceIndex = commandIndex + command.length - 1;
    const closingBraceIndex = findClosingTexBrace(tex, openingBraceIndex);
    if (closingBraceIndex === null) {
      output.push(tex.slice(cursor));
      break;
    }

    output.push(tex.slice(cursor, openingBraceIndex + 1));
    let escaped = false;
    for (let bodyIndex = openingBraceIndex + 1; bodyIndex < closingBraceIndex; bodyIndex += 1) {
      const character = tex[bodyIndex] ?? "";
      if (escaped) {
        output.push(character);
        escaped = false;
      } else if (character === "\\") {
        output.push(character);
        escaped = true;
      } else if (character === "_") {
        output.push("\\_");
      } else {
        output.push(character);
      }
    }
    output.push("}");
    cursor = closingBraceIndex + 1;
  }

  return output.join("");
}

function normalizeLiteralTextCommandsInMathChunk(
  markdown: string,
  markerPrefix: string | null,
): string {
  const output: string[] = [];
  const destinations = extractMarkdownLinkDestinations(markdown);
  let destinationIndex = 0;

  forEachSegmentOutsidePlaceholders(
    markdown,
    markerPrefix,
    (segmentStart, segmentEnd) => {
      let cursor = segmentStart;

      while (cursor < segmentEnd) {
        while (destinationIndex < destinations.length) {
          const candidate = destinations[destinationIndex];
          if (!candidate || candidate.end > cursor) break;
          destinationIndex += 1;
        }
        const destination = destinations[destinationIndex];
        if (destination && cursor >= destination.start) {
          // A real destination encountered outside an admitted math span is
          // inert source, even when its filename contains convincing
          // `$\texttt{...}$`. For a real formula that starts before link-shaped
          // TeX content, the whole math body is repaired below before this
          // cursor reaches it.
          const destinationEnd = Math.min(destination.end, segmentEnd);
          output.push(markdown.slice(cursor, destinationEnd));
          cursor = destinationEnd;
          continue;
        }

        const character = markdown[cursor] ?? "";
        if (character !== "$" || isEscapedCharacter(markdown, cursor)) {
          output.push(character);
          cursor += 1;
          continue;
        }

        const delimiterLength = characterRunLength(markdown, cursor, "$");
        if (delimiterLength !== 1 && delimiterLength !== 2) {
          const runEnd = Math.min(cursor + delimiterLength, segmentEnd);
          output.push(markdown.slice(cursor, runEnd));
          cursor = runEnd;
          continue;
        }

        const contentStart = cursor + delimiterLength;
        if (contentStart >= segmentEnd) {
          output.push(markdown.slice(cursor, segmentEnd));
          cursor = segmentEnd;
          continue;
        }

        const closingIndex = findClosingDollarDelimiter(
          markdown,
          contentStart,
          segmentEnd,
          delimiterLength,
        );
        if (closingIndex === null) {
          output.push(markdown.slice(cursor, contentStart));
          cursor = contentStart;
          continue;
        }

        if (
          delimiterLength === 1 &&
          !hasChatInlineMathBoundaries(
            markdown.slice(cursor, closingIndex + 1),
            closingIndex + 1 < segmentEnd ? markdown.charCodeAt(closingIndex + 1) : null,
          )
        ) {
          // Currency cannot authorize a TeX repair in the prose between prices.
          // Advance only past this dollar so a later real formula is still found.
          output.push("$");
          cursor = contentStart;
          continue;
        }

        output.push(markdown.slice(cursor, contentStart));
        output.push(escapeTextttLiteralUnderscores(markdown.slice(contentStart, closingIndex)));
        output.push(markdown.slice(closingIndex, closingIndex + delimiterLength));
        cursor = closingIndex + delimiterLength;
      }
    },
    (placeholderStart, placeholderEnd) => {
      output.push(markdown.slice(placeholderStart, placeholderEnd));
    },
  );

  return output.join("");
}

function normalizeLiteralTextCommandsInMath(text: string): string {
  // Provider models occasionally put source identifiers inside `\texttt`
  // without escaping underscores. KaTeX correctly treats those underscores as
  // invalid text-mode syntax and emits a visible red parse error. Repair only
  // normalized math regions, after all supported provider delimiter shapes
  // have become `$`/`$$`, while retaining raw persisted provider output.
  if (!text.includes("\\texttt{") || !text.includes("$") || !text.includes("_")) {
    return text;
  }

  const protectedSpans = filterCodeSpansOutsideClosedDisplayMath(
    text,
    collectMarkdownCodeNodes(text),
  );
  if (protectedSpans.length === 0) {
    return normalizeLiteralTextCommandsInMathChunk(text, null);
  }

  const markerPrefix = allocateCodeMarkerPrefix(text);
  const originals: string[] = [];
  const pieces: string[] = [];
  let cursor = 0;

  for (const span of protectedSpans) {
    if (span.start < cursor) continue;
    pieces.push(text.slice(cursor, span.start), `${markerPrefix}${originals.length}END`);
    originals.push(text.slice(span.start, span.end));
    cursor = span.end;
  }
  pieces.push(text.slice(cursor));

  const transformed = normalizeLiteralTextCommandsInMathChunk(pieces.join(""), markerPrefix);
  return restorePlaceholders(transformed, markerPrefix, originals);
}

/**
 * Providers do not consistently delimit math. Normalize common chat output
 * shapes before the Markdown AST is built so KaTeX handles them as math, while
 * leaving ordinary non-math code fences untouched.
 */
export function normalizeChatMarkdownMath(text: string): string {
  // Restore destinations before math-only text repairs: link-shaped content
  // can be literal TeX inside an already delimited formula, e.g.
  // `$\texttt{[f](a_b.md)}$`, and its underscores must still be repaired.
  return normalizeLiteralTextCommandsInMath(
    transformOutsideMarkdownLinkDestinations(text, (protectedText) =>
      normalizeMathFencesAndProtectCode(protectedText, (maskedText, markerPrefix) =>
        transformOutsideWindowsPathSpans(maskedText, (safeText) =>
          normalizeStandaloneMathParagraphs(
            normalizeLatexDelimiters(
              normalizeDollarDisplayDelimiters(
                normalizeTableRowMathDelimiters(safeText, markerPrefix),
                markerPrefix,
              ),
              markerPrefix,
            ),
            markerPrefix,
          ),
        ),
      ),
    ),
  );
}
