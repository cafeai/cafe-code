import { chatMarkdownSource } from "./chatMarkdownSource";

interface MarkdownPiece {
  readonly start: number;
  readonly text: string;
}

export interface MarkdownLayout {
  readonly source: string;
  readonly pieces: readonly MarkdownPiece[];
}

const MAX_PIECES = 128;
const MIN_PIECE_CHARS = 256;
const splittable = new Set(["paragraph", "code", "math", "heading", "table", "thematicBreak"]);

/**
 * Partition normalized display text, never raw provider data. A blank line
 * alone proves nothing inside a fence, list, table or equation. Only cut
 * between complete top-level parser nodes, before an unindented sibling.
 * Each piece still runs through the normal renderer and URL policy.
 *
 * A later reference/footnote definition can change the first paragraph.
 * Fall back to a single document as soon as that syntax is possible. A BOM
 * must also never acquire start-of-file semantics by moving into a new piece.
 * Keep image-bearing replies under one parent from the first image marker,
 * so a late definition cannot remount a loaded image or reset its geometry.
 */
export function layoutStreamingMarkdown(
  source: string,
  streaming: boolean,
  previous: MarkdownLayout | null,
): MarkdownLayout {
  if (previous?.source === source) return previous;
  const whole = (): MarkdownLayout => ({ source, pieces: [{ start: 0, text: source }] });
  if (
    source.length < MIN_PIECE_CHARS ||
    source.includes("]:") ||
    source.includes("![") ||
    source.includes("\uFEFF")
  ) {
    return whole();
  }

  const prior = previous && source.startsWith(previous.source) ? previous : null;
  if (!streaming && !prior) return whole();
  const start = prior?.pieces.at(-1)?.start ?? 0;
  const tail = source.slice(start);
  const pieces = prior?.pieces.slice(0, -1) ?? [];
  // A previously painted sibling must not be re-parented into a new piece.
  // In particular this preserves loaded images and open table controls.
  const painted = prior?.source.length ?? 0;
  const probe = Math.max(start, painted - 4);
  let split = start;
  if (
    streaming &&
    pieces.length < MAX_PIECES - 1 &&
    tail.length >= MIN_PIECE_CHARS &&
    /\n\r?\n\S/u.test(source.slice(probe))
  ) {
    const { children } = chatMarkdownSource.parse(tail);
    for (let index = 1; index < children.length && pieces.length < MAX_PIECES - 1; index++) {
      const left = children[index - 1]!;
      const right = children[index]!;
      const end = left.position?.end.offset;
      const next = right.position?.start.offset;
      if (
        end === undefined ||
        next === undefined ||
        right.position?.start.column !== 1 ||
        start + next < painted ||
        start + next - split < MIN_PIECE_CHARS ||
        !splittable.has(left.type) ||
        !/^(?:\r?\n){2,}$/u.test(tail.slice(end, next))
      )
        continue;
      pieces.push({ start: split, text: source.slice(split, start + next) });
      split = start + next;
    }
  }
  pieces.push({ start: split, text: source.slice(split) });
  return { source, pieces };
}
