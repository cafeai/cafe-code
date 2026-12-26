import { syntaxColors } from "~/lib/syntaxColors";
import DOMPurify from "dompurify";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "../../hooks/useTheme";
import { getChatCodeHighlighter } from "../../lib/chatCodeHighlighter";
import { resolveDiffThemeName } from "../../lib/diffRendering";
import { INLINE_DOCUMENT_CSP } from "../../lib/inlineHtml";
import ChatMarkdown from "../ChatMarkdown";

// Forms need submit events for local handlers. The enclosing document's
// form-action policy still prevents a submission from leaving the preview.
const interactiveSandbox = "allow-scripts allow-forms";

function interactiveDocument(name: string, text: string) {
  // A document's own CSP cannot stop it navigating its *own* frame. Keep a
  // fixed outer document whose frame-src blocks replacement by a remote page.
  // The inner srcdoc inherits its policy and preserves the original document,
  // including root attributes, fragment changes and location.reload().
  const frame = document.createElement("iframe");
  frame.title = name;
  frame.setAttribute("sandbox", interactiveSandbox);
  frame.referrerPolicy = "no-referrer";
  frame.srcdoc = text;
  // Let the DOM serialize the untrusted title and source as attribute values.
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${INLINE_DOCUMENT_CSP}"><meta name="referrer" content="no-referrer"><style>html,body,iframe{display:block;margin:0;border:0;width:100%;height:100%}</style>${frame.outerHTML}`;
}

function staticDocument(text: string, dark: boolean) {
  // Parse in the inert template document first. Discard navigations (even
  // refresh and base URL changes), form controls, scripts and subdocuments.
  // The opaque sandbox has its own CSP before any authored styles or markup.
  const template = document.createElement("template");
  template.innerHTML = text;
  const safe = DOMPurify.sanitize(template.content, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      "meta",
      "base",
      "script",
      "iframe",
      "embed",
      "object",
      "frame",
      "link",
      "form",
      "button",
      "input",
      "select",
      "textarea",
      "audio",
      "video",
      "source",
      "img",
      "picture",
      "template",
    ],
    FORBID_ATTR: [
      "href",
      "src",
      "srcset",
      "ping",
      "target",
      "action",
      "formaction",
      "background",
      "download",
      "contenteditable",
    ],
    ALLOW_DATA_ATTR: false,
  });
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer"><style>:root{color-scheme:${dark ? "dark" : "light"}}body{font:1rem/1.55 system-ui;overflow-wrap:anywhere;margin:1.25rem}pre{overflow:auto}</style></head><body>${safe}</body></html>`;
}

type Line = readonly { content: string; offset: number; color?: string | undefined }[];
function Source({
  text,
  name,
  line,
  wordWrap,
}: {
  text: string;
  name: string;
  line: number | null;
  wordWrap: boolean;
}) {
  const { resolvedTheme } = useTheme();
  const target = useRef<HTMLSpanElement>(null);
  const lines = useMemo(() => text.split(/\r?\n/u), [text]);
  const [highlight, setHighlight] = useState<{
    text: string;
    tokens: readonly Line[];
    theme: string;
  } | null>(null);
  useLayoutEffect(() => {
    if (line) target.current?.scrollIntoView({ block: "center" });
  }, [line]);
  useEffect(() => {
    const language = name.split(".").at(-1)?.toLowerCase();
    // Keep pathological minified lines and large source files off the
    // synchronous tokenizer. The original text remains readable/selectable.
    if (
      !language ||
      !/^[a-z0-9]{1,12}$/u.test(language) ||
      text.length > 100000 ||
      lines.length > 3000 ||
      lines.some((value) => value.length > 4096)
    )
      return;
    let retired = false;
    void getChatCodeHighlighter(language)
      .then((highlighter) => {
        if (retired) return;
        const { tokens } = highlighter.codeToTokens(text, {
          lang: language,
          theme: resolveDiffThemeName(resolvedTheme),
          colorReplacements: syntaxColors(
            highlighter,
            resolveDiffThemeName(resolvedTheme),
            language,
          ),
        });
        if (!retired) setHighlight({ text, tokens, theme: resolvedTheme });
      })
      .catch(() => {
        /* Unknown languages keep the plain, numbered view. */
      });
    return () => {
      retired = true;
    };
  }, [text, lines, name, resolvedTheme]);
  const tokens =
    highlight?.text === text && highlight.theme === resolvedTheme ? highlight.tokens : null;
  // Reflow the original text with CSS. Splitting long lines into extra rows
  // would change copied text, highlighting offsets and line-link targets.
  const layout = wordWrap
    ? "w-full whitespace-pre-wrap [overflow-wrap:anywhere]"
    : "w-max min-w-full whitespace-pre";
  // Avoid allocating rows and gutters for every newline in very large files.
  // The plain text fallback shares the same wrapping and selection behavior.
  if (lines.length > 12000) return <pre className={`${layout} p-3 font-mono text-xs`}>{text}</pre>;
  return (
    <pre
      className={`${layout} py-3 font-mono text-xs leading-6 text-foreground bg-(--syntax-background)`}
    >
      <code className="block">
        {lines.map((value, i) => (
          <span
            key={i + 1}
            ref={line === i + 1 ? target : undefined}
            className={line === i + 1 ? "flex bg-accent text-accent-foreground" : "flex"}
          >
            {/* Each logical line owns one gutter cell, including blank lines.
                Wrapped continuations stay aligned with the start of the text. */}
            <span
              aria-hidden
              className="sticky left-0 mr-4 w-14 shrink-0 select-none border-r border-border-subtle bg-card px-2 text-right whitespace-nowrap text-muted-foreground"
            >
              {i + 1}
            </span>
            <span className="min-w-0 pr-3">
              {tokens?.[i]?.map((token) => (
                <span key={token.offset} style={{ color: token.color }}>
                  {token.content}
                </span>
              )) ?? value}
            </span>
          </span>
        ))}
      </code>
    </pre>
  );
}

export function ChatFileDocument({
  text,
  name,
  interactiveHtml,
  line,
  kind,
  wordWrap,
}: {
  text: string;
  name: string;
  interactiveHtml: boolean;
  line: number | null;
  kind: "markdown" | "html" | "text";
  wordWrap: boolean;
}) {
  const { resolvedTheme } = useTheme();
  const html = useMemo(() => {
    if (kind !== "html") return null;
    return interactiveHtml
      ? interactiveDocument(name, text)
      : staticDocument(text, resolvedTheme === "dark");
  }, [kind, interactiveHtml, name, text, resolvedTheme]);
  if (html !== null)
    return (
      <iframe
        className="h-full w-full border-0"
        title={name}
        sandbox={interactiveHtml ? interactiveSandbox : ""}
        referrerPolicy="no-referrer"
        srcDoc={html}
      />
    );
  if (kind === "markdown")
    return (
      <article className="mx-auto max-w-3xl p-5 [overflow-wrap:anywhere]">
        <ChatMarkdown text={text} cwd={undefined} documentPreview />
      </article>
    );
  return <Source name={name} line={line} text={text} wordWrap={wordWrap} />;
}
