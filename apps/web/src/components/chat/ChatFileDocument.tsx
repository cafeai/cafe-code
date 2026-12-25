import DOMPurify from "dompurify";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "../../hooks/useTheme";
import { getChatCodeHighlighter } from "../../lib/chatCodeHighlighter";
import { resolveDiffThemeName } from "../../lib/diffRendering";
import ChatMarkdown from "../ChatMarkdown";

function safeHtml(text: string, dark: boolean) {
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
function Source({ text, name, line }: { text: string; name: string; line: number | null }) {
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
  // Avoid allocating two DOM elements for each newline in a pathological
  // file. This fallback preserves every character and remains selectable.
  if (lines.length > 12000) return <pre className="p-3 font-mono text-xs">{text}</pre>;
  return (
    <pre className="w-max min-w-full py-3 font-mono text-xs leading-6 text-foreground">
      <code>
        {lines.map((value, i) => (
          <span
            key={i + 1}
            ref={line === i + 1 ? target : undefined}
            className={line === i + 1 ? "block bg-accent text-accent-foreground" : "block"}
          >
            <span
              aria-hidden
              className="sticky left-0 mr-4 inline-block min-w-12 select-none border-r border-border-subtle bg-card px-2 text-right text-muted-foreground"
            >
              {i + 1}
            </span>
            {tokens?.[i]?.map((token) => (
              <span key={token.offset} style={{ color: token.color }}>
                {token.content}
              </span>
            )) ?? value}
          </span>
        ))}
      </code>
    </pre>
  );
}

export function ChatFileDocument({
  text,
  name,
  line,
  kind,
}: {
  text: string;
  name: string;
  line: number | null;
  kind: "markdown" | "html" | "text";
}) {
  const { resolvedTheme } = useTheme();
  const html = useMemo(
    () => (kind === "html" ? safeHtml(text, resolvedTheme === "dark") : null),
    [kind, text, resolvedTheme],
  );
  if (html !== null)
    return (
      <iframe
        className="h-full w-full border-0"
        title={name}
        sandbox=""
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
  return <Source name={name} line={line} text={text} />;
}
