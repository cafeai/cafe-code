/**
 * The state-coloured ring around the message box, written straight onto the
 * mounted frames. Its colour moves several times a second while a chat works.
 * As a variable on the page root, every move restyled the whole transcript and
 * froze a long chat for about 200 ms.
 */
const COMPOSER_RING_VARIABLE = "--cafe-ambiance-composer-ring";

const frames = new Set<HTMLElement>();
let ring = "";

function paint(frame: HTMLElement) {
  if (ring) frame.style.setProperty(COMPOSER_RING_VARIABLE, ring);
  else frame.style.removeProperty(COMPOSER_RING_VARIABLE);
}

/** An empty string removes the ring. */
export function setComposerRing(next: string): void {
  if (next === ring) return;
  ring = next;
  frames.forEach(paint);
}

/** Ref for a `cafe-ambiance-composer-frame` element. */
export function composerRingFrameRef(frame: HTMLElement | null) {
  if (!frame) return;
  frames.add(frame);
  paint(frame);
  return () => {
    frames.delete(frame);
    frame.style.removeProperty(COMPOSER_RING_VARIABLE);
  };
}
