import type { DiffsHighlighter } from "@pierre/diffs";
import { syntaxScopes } from "@cafecode/shared/renderPlugins";
import type { DiffThemeName } from "./diffRendering";

const palettes = new Map<string, Record<string, string>>();

// Shiki resolves TextMate scopes before rendering tokens. Preserve its chosen
// color as the fallback so cached HTML and open files react to theme changes
// without loading another grammar or invalidating any token cache.
export function syntaxColors(
  highlighter: DiffsHighlighter,
  theme: DiffThemeName,
  language: string,
) {
  const diff = language === "diff" || language === "patch";
  const key = theme + (diff ? "-diff" : "");
  const cached = palettes.get(key);
  if (cached) return cached;
  const palette = highlighter.getTheme(theme);
  const replacements: Record<string, string> = {};
  function bind(role: string, value: string | undefined) {
    if (!value) return;
    const color = value.toLowerCase();
    // In Pierre Light, punctuation and parameters share one color.
    replacements[color] ??= "var(--syntax-" + role + "," + color + ")";
  }
  bind("text", palette.fg);
  for (const [role, scope] of Object.entries(syntaxScopes)) {
    const setting = palette.settings.find((s) =>
      Array.isArray(s.scope) ? s.scope.includes(scope) : s.scope === scope,
    );
    const name =
      diff && role === "string" ? "inserted" : diff && role === "special" ? "deleted" : role;
    bind(name, setting?.settings.foreground);
  }
  palettes.set(key, replacements);
  return replacements;
}
