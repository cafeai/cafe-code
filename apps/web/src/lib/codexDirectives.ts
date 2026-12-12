import { chatMarkdownSource } from "./chatMarkdownSource";

export type CodexDirective =
  | { readonly kind: "computer-use"; readonly title: string }
  | { readonly kind: "template"; readonly title: string; readonly skillName: string };

export type CodexAssistantPhase = "commentary" | "final_answer" | "unknown";
type DirectiveOptions = { readonly streaming?: boolean; readonly phase?: CodexAssistantPhase };

// @oai/cua-repl 0.1.8 task-completion.md specifies one commentary message,
// including cancellation. Template Creator's response format instead appends
// a card paragraph to prose and can repeat it for a batch.
const COMPUTER_PREFIX = "::browser-complete{";
const TEMPLATE_PREFIX = "::artifact-template{";
const COMPUTER_KEYS = ["title"];
const TEMPLATE_KEYS = [
  "skill_name",
  "skill_directory",
  "display_name",
  "artifact_kind",
  "gallery_kind",
];
const TEMPLATE_KINDS = new Set([
  "document",
  "presentation",
  "spreadsheet",
  "google-docs",
  "google-slides",
  "google-sheets",
  "email",
  "slack",
]);
// A short activity headline, including room for escaped quotes. Template
// directives have a separate source bound because of the directory field.
const MAX_TITLE_LENGTH = 256;
const MAX_COMPUTER_LENGTH = MAX_TITLE_LENGTH * 2 + 64;
const MAX_TEMPLATE_LENGTH = 8192;
const QUOTED_VALUE = /((?:[^"\\]|\\["\\])*)"/uy;

function templateResult(values: ReadonlyMap<string, string>): CodexDirective | undefined {
  const skillName = values.get("skill_name");
  const name = values.get("display_name");
  const kind = values.get("artifact_kind");
  const gallery = values.get("gallery_kind");
  // Template Creator's create-template-skill.mjs bounds both names at 64.
  // The directory is metadata only. Never resolve it, expose it as a link,
  // or treat a provider-authored skill name as an installed skill.
  if (
    !skillName ||
    skillName.length > 64 ||
    !/^artifact-template-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(skillName) ||
    !name ||
    name.length > 64 ||
    !values.has("skill_directory") ||
    !kind ||
    (kind === "image"
      ? gallery !== "imagegen" && gallery !== "product-design"
      : gallery !== undefined || !TEMPLATE_KINDS.has(kind))
  )
    return;
  return { kind: "template", title: name, skillName };
}

// Consume complete quoted values before looking for the closing brace. Even
// at a stream boundary a brace inside a name is data, never a terminator.
function parseDirective(
  line: string,
  prefix: typeof COMPUTER_PREFIX | typeof TEMPLATE_PREFIX,
): CodexDirective | "pending" | undefined {
  if (prefix.startsWith(line)) return "pending";
  if (!line.startsWith(prefix) || /[\p{Cc}\u2028\u2029]/u.test(line)) return;
  const keys = prefix === COMPUTER_PREFIX ? COMPUTER_KEYS : TEMPLATE_KEYS;
  const values = new Map<string, string>();
  let cursor = prefix.length;
  while (cursor < line.length) {
    const start = cursor;
    const key = keys.find((key) => line.startsWith(key + '="', start));
    if (!key) {
      const tail = line.slice(cursor);
      return keys.some((key) => !values.has(key) && (key + '="').startsWith(tail))
        ? "pending"
        : undefined;
    }
    if (values.has(key)) return;
    cursor += key.length + 2;
    QUOTED_VALUE.lastIndex = cursor;
    const match = QUOTED_VALUE.exec(line);
    if (!match) {
      return /^(?:[^"\\]|\\["\\])*\\?$/u.test(line.slice(cursor)) ? "pending" : undefined;
    }
    const value = match[1]!.replace(/\\(["\\])/gu, "$1");
    if (!value.trim()) return;
    values.set(key, value);
    cursor = QUOTED_VALUE.lastIndex;
    if (cursor === line.length) return "pending";
    if (line[cursor] === "}") {
      if (cursor + 1 !== line.length) return;
      if (prefix === TEMPLATE_PREFIX) return templateResult(values);
      return value.length <= MAX_TITLE_LENGTH ? { kind: "computer-use", title: value } : undefined;
    }
    if (line[cursor] !== " " || values.size === keys.length) return;
    while (line[cursor] === " ") cursor++;
  }
  return "pending";
}

function hasPartialTemplatePrefix(source: string): boolean {
  // A streaming message ending in ordinary punctuation such as "Steps:"
  // should not pay for an extra Markdown parse. Check only the final line
  // with room for CommonMark's three spaces of optional indentation.
  const tail = source.slice(-TEMPLATE_PREFIX.length - 3);
  const line = tail.slice(Math.max(tail.lastIndexOf("\n"), tail.lastIndexOf("\r")) + 1).trimStart();
  return line.length > 0 && TEMPLATE_PREFIX.startsWith(line);
}

/** Replace only whole, top-level directive paragraphs in the original source.
 * A still-possible prefix is withheld only at the live tail. On interruption
 * or divergence normal Markdown gets the entire original paragraph back. */
export function projectCodexDirectives(
  source: string,
  options: DirectiveOptions,
  render: (directive: CodexDirective) => string,
): string {
  const computer =
    options.phase !== "final_answer" &&
    source.length <= MAX_COMPUTER_LENGTH &&
    source.trimStart().startsWith(":");
  const template =
    options.phase !== "commentary" &&
    (source.includes(TEMPLATE_PREFIX) || (options.streaming && hasPartialTemplatePrefix(source)));
  if (!computer && !template) return source;

  const root = chatMarkdownSource.parse(source);
  let cursor = 0;
  const pieces: string[] = [];
  for (const node of root.children) {
    if (node.type !== "paragraph" || !node.position) continue;
    const { start, end } = node.position;
    if (
      start.line !== end.line ||
      start.offset === undefined ||
      end.offset === undefined ||
      end.offset - start.offset > MAX_TEMPLATE_LENGTH ||
      source[start.offset] !== ":"
    )
      continue;
    const line = source.slice(start.offset, end.offset).trimEnd();
    const result =
      (computer && root.children.length === 1
        ? parseDirective(line, COMPUTER_PREFIX)
        : undefined) ?? (template ? parseDirective(line, TEMPLATE_PREFIX) : undefined);
    if (!result || (result === "pending" && !(options.streaming && end.offset === source.length)))
      continue;
    pieces.push(source.slice(cursor, start.offset), result === "pending" ? "" : render(result));
    cursor = end.offset;
  }
  if (cursor === 0) return source;
  pieces.push(source.slice(cursor));
  return pieces.join("");
}

/** Keep a single Markdown document for reference links, citation numbers and
 * stable image mounts. Titles must remain plain data through every normalizer.
 * A private, source-absent prefix keeps provider text distinct from our keys. */
export function prepareCodexDirectives(source: string, options: DirectiveOptions) {
  let prefix: string | undefined;
  let directives: Map<string, CodexDirective> | undefined;
  const text = projectCodexDirectives(source, options, (directive) => {
    if (!prefix) {
      do {
        prefix = "CAFERESULT" + crypto.getRandomValues(new Uint32Array(4)).join("X") + "X";
      } while (source.includes(prefix));
    }
    directives ??= new Map();
    const token = prefix + directives.size + "END";
    directives.set(token, directive);
    return token;
  });
  return { text, directives };
}

export function restoreCodexDirectiveCopyText(
  text: string,
  directives: ReadonlyMap<string, CodexDirective> | undefined,
): string {
  if (!directives) return text;
  return text.replace(/CAFERESULT[0-9X]+END/gu, (token) => {
    const directive = directives.get(token);
    if (!directive) return token;
    return directive.kind === "computer-use"
      ? directive.title
      : `${directive.title} ($${directive.skillName})`;
  });
}
