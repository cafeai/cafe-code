import { CAFE_THREAD_ID_PREFIX, ThreadId } from "@cafecode/contracts";
import { findCafeSecretRanges } from "@cafecode/shared/cafeSecrets";

// Bare UUIDs can identify anything. Only complete Cafe IDs in prose are
// references, never a prefix of a longer identifier, path or filename.
const HEX = "[0-9a-fA-F]";
const CHAT_REFERENCE = new RegExp(
  String.raw`(?<![\w$/\\-])${CAFE_THREAD_ID_PREFIX}${HEX}{8}(?:-${HEX}{4}){3}-${HEX}{12}(?![\w/\\-]|\.\w)`,
  "g",
);

interface ChatReferenceRange {
  readonly threadId: ThreadId;
  readonly start: number;
  readonly end: number;
}

export function findChatReferences(text: string): readonly ChatReferenceRange[] {
  if (!text.includes(CAFE_THREAD_ID_PREFIX)) return [];
  const ranges: ChatReferenceRange[] = [];
  const secrets = findCafeSecretRanges(text);
  let secret = 0;
  for (const match of text.matchAll(CHAT_REFERENCE)) {
    const start = match.index;
    while (secret < secrets.length && secrets[secret]!.end <= start) secret++;
    if (secret < secrets.length && secrets[secret]!.start <= start) continue;
    ranges.push({ threadId: ThreadId.make(match[0]), start, end: start + match[0].length });
  }
  return ranges;
}
