export type ComposerPromptSegment =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "skill";
      name: string;
    };

const SKILL_TOKEN_REGEX = /(^|\s)\$([a-zA-Z][a-zA-Z0-9:_-]*)(?=\s)/g;

function pushTextSegment(segments: ComposerPromptSegment[], text: string): void {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.type === "text") {
    last.text += text;
    return;
  }
  segments.push({ type: "text", text });
}

export function splitPromptIntoComposerSegments(prompt: string): ComposerPromptSegment[] {
  const segments: ComposerPromptSegment[] = [];
  if (!prompt) {
    return segments;
  }

  let cursor = 0;
  for (const match of prompt.matchAll(SKILL_TOKEN_REGEX)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const skillName = match[2] ?? "";
    const matchIndex = match.index ?? 0;
    const start = matchIndex + prefix.length;
    const end = start + fullMatch.length - prefix.length;
    if (skillName.length === 0 || start < cursor) {
      continue;
    }
    if (start > cursor) {
      pushTextSegment(segments, prompt.slice(cursor, start));
    }
    segments.push({ type: "skill", name: skillName });
    cursor = end;
  }

  if (cursor < prompt.length) {
    pushTextSegment(segments, prompt.slice(cursor));
  }

  return segments;
}
