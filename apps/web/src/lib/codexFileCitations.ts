import { replaceCodexFileCitations } from "@cafecode/shared/codexFileCitations";
import { formatMarkdownFileCitation } from "../markdown-links";
import { chatMarkdownSource } from "./chatMarkdownSource";

/** Do not parse ordinary replies or invent a directory for unbound citations. */
export function normalizeCodexFileCitations(source: string, cwd?: string, standalone = false) {
  if (!source.includes(":codex-file-citation{")) return source;
  return replaceCodexFileCitations(source, chatMarkdownSource.parse(source), (path) =>
    formatMarkdownFileCitation(path, cwd, standalone),
  );
}
