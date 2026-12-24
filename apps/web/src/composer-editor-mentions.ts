import type { ThreadId } from "@cafecode/contracts";
import { findChatReferences } from "./chatReferences";

export type ComposerPromptSegment =
  | { type: "text"; text: string }
  | { type: "skill"; name: string }
  | { type: "chat"; threadId: ThreadId };

const SKILL_TOKEN_REGEX = /(^|\s)\$([a-zA-Z][a-zA-Z0-9:_-]*)(?=\s|$)/g;

export function splitPromptIntoComposerSegments(
  prompt: string,
  mode: "composer" | "message" = "composer",
): ComposerPromptSegment[] {
  const segments: ComposerPromptSegment[] = [];
  function appendText(text: string) {
    let cursor = 0;
    if (text.includes("$")) {
      for (const match of text.matchAll(SKILL_TOKEN_REGEX)) {
        const end = match.index + match[0].length;
        // Keep the last skill editable until the user accepts it with a space.
        if (end === text.length && mode === "composer") break;
        const start = match.index + match[1]!.length;
        if (start > cursor) segments.push({ type: "text", text: text.slice(cursor, start) });
        segments.push({ type: "skill", name: match[2]! });
        cursor = end;
      }
    }
    if (cursor < text.length) segments.push({ type: "text", text: text.slice(cursor) });
  }

  let cursor = 0;
  for (const chat of findChatReferences(prompt)) {
    appendText(prompt.slice(cursor, chat.start));
    segments.push({ type: "chat", threadId: chat.threadId });
    cursor = chat.end;
  }
  appendText(prompt.slice(cursor));
  return segments;
}
