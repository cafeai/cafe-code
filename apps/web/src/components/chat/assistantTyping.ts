/** Small provider deltas already look like typing. Only animate a burst
 * appended to visible text. Corrections and virtualized row reuse must
 * never progressively reveal a superseded response. */
export function shouldAnimateAppend(previous: string, next: string): boolean {
  return previous.length > 0 && next.length - previous.length >= 80 && next.startsWith(previous);
}

export const TYPING_BURST_MS = 192;

/** Spend a fraction of the *time* remaining, with a fixed deadline even
 * when more chunks arrive. Delayed frames catch up in one paint. Only slice
 * display text, never change the value used by copy or lifecycle controls. */
export function advanceTyping(
  target: string,
  displayedLength: number,
  elapsedMs: number,
  remainingMs: number,
): string {
  if (elapsedMs >= remainingMs || displayedLength >= target.length) return target;
  const step = Math.ceil(((target.length - displayedLength) * elapsedMs) / remainingMs);
  let end = displayedLength + step;
  const last = target.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end++;
  return target.slice(0, end);
}
