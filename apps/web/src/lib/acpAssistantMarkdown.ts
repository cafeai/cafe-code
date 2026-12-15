import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import type { TurnId } from "@cafecode/contracts";
import type { HistoricalWorkLogSummary, TimelineEntry, WorkLogEntry } from "../session-logic";
import type { ChatMessage } from "../types";
import { remarkChatMath } from "./remarkChatMath";

// Use the renderer's delimiter settings so literal tildes cannot authorize a
// repair that would move separate assistant messages across a tool entry.
const sourceParser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkChatMath)
  .freeze();
const MAX_MARKDOWN_REPAIR_CHARS = 32_768;
const MAX_TOOL_ENTRIES_BETWEEN_FRAGMENTS = 64;
const MAX_MARKDOWN_REPAIR_FRAGMENTS = 4;
const ACP_SEGMENT_ID =
  /^(assistant:assistant:[^\r\n]{1,1024}:runtime:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:segment:)(0|[1-9][0-9]{0,14})$/u;
/**
 * An append can change row membership only if there is a consecutive ACP
 * fragment to join across a tool seam. A single Gemini segment is as cheap
 * as a normal assistant message. The full parser still decides every join.
 */
export function hasAcpMarkdownNeighbor(
  id: string,
  positions: ReadonlyMap<string, number>,
): boolean {
  const match = ACP_SEGMENT_ID.exec(id);
  if (!match) return false;
  const index = Number(match[2]);
  return positions.has(match[1]! + (index - 1)) || positions.has(match[1]! + (index + 1));
}

const INLINE_DELIMITED_TYPES = new Set([
  "delete",
  "emphasis",
  "inlineCode",
  "inlineMath",
  "linkReference",
  "strong",
]);

type MessageEntry = Extract<TimelineEntry, { kind: "message" }>;
type DisplayTimelineEntry = TimelineEntry & { readonly displayMarkdown?: string };
interface MarkdownSourceNode {
  readonly type: string;
  readonly position?:
    | {
        readonly start: { readonly offset?: number | undefined };
        readonly end: { readonly offset?: number | undefined };
      }
    | undefined;
  readonly children?: ReadonlyArray<MarkdownSourceNode> | undefined;
}
const markdownProofByEndpoints = new WeakMap<
  ChatMessage,
  WeakMap<ChatMessage, { readonly middle: ReadonlyArray<ChatMessage>; readonly matches: boolean }>
>();

function assistantFragment(entry: TimelineEntry | undefined) {
  if (
    entry?.kind !== "message" ||
    entry.message.role !== "assistant" ||
    !entry.message.turnId ||
    (entry.message.attachments?.length ?? 0) > 0
  ) {
    return null;
  }
  const id = ACP_SEGMENT_ID.exec(entry.message.id);
  return id ? { entry, family: id[1]!, index: Number(id[2]), turnId: entry.message.turnId } : null;
}

function isOrdinaryTool(entry: WorkLogEntry, turnId: TurnId): boolean {
  return (
    entry.turnId === turnId &&
    entry.tone === "tool" &&
    entry.toolCallId !== undefined &&
    entry.itemType !== undefined &&
    entry.itemType !== "context_compaction" &&
    entry.itemType !== "collab_agent_tool_call" &&
    entry.requestKind === undefined &&
    entry.subagent === undefined &&
    entry.providerDiagnostic === undefined
  );
}

function hasHistoricalToolSeam(
  summary: HistoricalWorkLogSummary | undefined,
  left: MessageEntry,
  right: MessageEntry,
  turnId: TurnId,
): boolean {
  if (!summary?.isHistoricalTurn) return false;
  const firstPreview = summary.previewEntries[0];
  // The collapsed preview contains a suffix of ordinary work. If its floor
  // falls inside the seam, earlier omitted rows might include attention or
  // another boundary that is required to stay between the messages.
  if (
    summary.snapshotEntryCount > summary.previewEntries.length &&
    (!firstPreview || firstPreview.createdAt > left.createdAt)
  ) {
    return false;
  }
  const isBetweenFragments = (entry: WorkLogEntry) =>
    entry.createdAt > left.createdAt && entry.createdAt < right.createdAt;
  if (summary.subagentEntries?.some(isBetweenFragments)) return false;
  const intervening = summary.previewEntries.filter(isBetweenFragments);
  return intervening.length > 0 && intervening.every((entry) => isOrdinaryTool(entry, turnId));
}

function hasExplicitClosingFence(source: string, start: number, end: number): boolean {
  const firstNewline = source.indexOf("\n", start);
  const lastNewline = source.lastIndexOf("\n", end - 1);
  if (firstNewline < start || lastNewline <= firstNewline || lastNewline >= end) return false;
  const opening = /^(?:`{3,}|~{3,}|\${2,})/u.exec(source.slice(start, firstNewline))?.[0];
  const closing = /^[ \t]*(?:`{3,}|~{3,}|\${2,})[ \t]*\r?$/u
    .exec(source.slice(lastNewline + 1, end))?.[0]
    ?.trim();
  // CommonMark also admits an unclosed fenced code block through EOF. It is
  // insufficient evidence for crossing a previously persisted message seam.
  return (
    opening !== undefined &&
    closing !== undefined &&
    closing[0] === opening[0] &&
    closing.length >= opening.length
  );
}

function hasMarkdownAcrossEverySeam(source: string, seams: ReadonlyArray<number>): boolean {
  let root: MarkdownSourceNode;
  try {
    root = sourceParser.parse(source);
  } catch {
    // A presentation repair must never stop a transcript from rendering.
    return false;
  }
  const pending = [root];
  const unresolved = new Set(seams);
  while (pending.length > 0) {
    const node = pending.pop()!;
    // Native image manifests are message-owned. Keep original message/URL
    // bindings intact even if a different construct crosses this seam.
    if (node.type === "image" || node.type === "imageReference") return false;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (unresolved.size > 0 && start !== undefined && end !== undefined) {
      const delimited =
        INLINE_DELIMITED_TYPES.has(node.type) ||
        (node.type === "link" && (source[start] === "[" || source[start] === "<")) ||
        ((node.type === "code" || node.type === "math") &&
          hasExplicitClosingFence(source, start, end));
      if (delimited) {
        for (const seam of unresolved) {
          if (start < seam && end > seam) unresolved.delete(seam);
        }
      }
    }
    if (node.children) {
      for (const child of node.children) pending.push(child);
    }
  }
  return unresolved.size === 0;
}

function cachedMarkdownProof(
  fragments: ReadonlyArray<{ right: { entry: MessageEntry } }>,
  source: string,
  seams: ReadonlyArray<number>,
): boolean {
  const first = fragments[0]!.right.entry.message;
  const last = fragments.at(-1)!.right.entry.message;
  let byLast = markdownProofByEndpoints.get(first);
  if (!byLast) {
    byLast = new WeakMap();
    markdownProofByEndpoints.set(first, byLast);
  }
  const cached = byLast.get(last);
  if (
    cached?.middle.length === fragments.length - 2 &&
    cached.middle.every((message, index) => message === fragments[index + 1]!.right.entry.message)
  ) {
    return cached.matches;
  }
  // Immutable message references expire with their snapshots. A streamed
  // edit invalidates only its own proof, not the rest of a long history.
  const matches = hasMarkdownAcrossEverySeam(source, seams);
  byLast.set(last, {
    middle: fragments.slice(1, -1).map((fragment) => fragment.right.entry.message),
    matches,
  });
  return matches;
}

function nextFragment(
  entries: ReadonlyArray<TimelineEntry>,
  historicalSummary: HistoricalWorkLogSummary | undefined,
  left: NonNullable<ReturnType<typeof assistantFragment>>,
  leftIndex: number,
) {
  let nextIndex = leftIndex + 1;
  while (nextIndex - leftIndex <= MAX_TOOL_ENTRIES_BETWEEN_FRAGMENTS) {
    const next = entries[nextIndex];
    if (next?.kind !== "work" || !isOrdinaryTool(next.entry, left.turnId)) break;
    nextIndex += 1;
  }
  const right = assistantFragment(entries[nextIndex]);
  if (
    !right ||
    right.turnId !== left.turnId ||
    right.family !== left.family ||
    right.index !== left.index + 1 ||
    (nextIndex === leftIndex + 1 &&
      !hasHistoricalToolSeam(historicalSummary, left.entry, right.entry, left.turnId))
  ) {
    return null;
  }
  return { right, nextIndex };
}

/**
 * ACP tool updates can leave separate assistant items halfway through
 * Markdown syntax. Rejoin only parser-proven fragments with exact
 * consecutive runtime IDs. This projects a display row and leaves both
 * canonical transcript messages, turn bindings and checkpoints untouched.
 */
export function repairAcpAssistantMarkdown(input: {
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly historicalWork?: ReadonlyMap<TurnId, HistoricalWorkLogSummary> | undefined;
  readonly completionAfter: string | null;
}): { entries: ReadonlyArray<DisplayTimelineEntry>; completionAfter: string | null } {
  let repaired: DisplayTimelineEntry[] | undefined;
  let completionAfter = input.completionAfter;
  for (let index = 0; index < input.entries.length; index += 1) {
    const entry = input.entries[index]!;
    const left = assistantFragment(entry);
    if (!left || !/[[_*`~$<]/u.test(left.entry.message.text.slice(0, MAX_MARKDOWN_REPAIR_CHARS))) {
      repaired?.push(entry);
      continue;
    }
    const fragments = [{ right: left, nextIndex: index }];
    const seams: number[] = [];
    let source = left.entry.message.text;
    while (fragments.length < MAX_MARKDOWN_REPAIR_FRAGMENTS) {
      const previous = fragments.at(-1)!;
      const candidate = nextFragment(
        input.entries,
        input.historicalWork?.get(left.turnId),
        previous.right,
        previous.nextIndex,
      );
      const text = candidate?.right.entry.message.text;
      if (!candidate || !text || source.length + text.length > MAX_MARKDOWN_REPAIR_CHARS) break;
      seams.push(source.length);
      source += text;
      fragments.push(candidate);
    }
    // A long link or code span may cross more than one tool notification.
    // Accept the longest bounded chain with syntax proof at every seam.
    while (seams.length > 0 && !cachedMarkdownProof(fragments, source, seams)) {
      source = source.slice(0, seams.pop()!);
      fragments.pop();
    }
    if (seams.length === 0) {
      repaired?.push(entry);
      continue;
    }
    const { right, nextIndex } = fragments.at(-1)!;
    repaired ??= input.entries.slice(0, index);
    // The first entry anchors scroll position. Forking through the last
    // canonical message includes both source fragments, and copy uses the
    // same joined Markdown as the display row.
    repaired.push({ ...left.entry, message: right.entry.message, displayMarkdown: source });
    for (let workIndex = index + 1; workIndex < nextIndex; workIndex += 1) {
      const block = input.entries[workIndex]!;
      if (block.kind === "work") repaired.push(block);
    }
    if (fragments.some((fragment) => fragment.right.entry.id === completionAfter)) {
      completionAfter = repaired.at(-1)!.id;
    }
    index = nextIndex;
  }
  return { entries: repaired ?? input.entries, completionAfter };
}
