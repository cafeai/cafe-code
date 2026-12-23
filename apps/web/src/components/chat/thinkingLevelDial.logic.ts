/** One stop on the composer's thinking-level dial. */
export interface ThinkingLevel {
  readonly id: string;
  readonly label: string;
}

export interface ThinkingLevelControl {
  /** Lowest to highest. Always at least two levels, and always lists `value`. */
  readonly levels: ReadonlyArray<ThinkingLevel>;
  readonly value: string;
  readonly onChange: (id: string) => void;
  /**
   * Identifies the chat, account, model and level names. A different key is a
   * different dial: it shows its level straight away instead of turning to it.
   */
  readonly ownerKey: string;
}

const KNOWN_LEVELS = [
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

/**
 * Providers disagree on direction: Claude and Codex list the lowest effort
 * first, Grok lists the highest first. Turning the dial up must always mean
 * more thinking, so known efforts are sorted. A list with any unfamiliar id
 * (such as a custom OpenCode variant) keeps the provider's own order.
 */
export function orderThinkingLevels(
  levels: ReadonlyArray<ThinkingLevel>,
): ReadonlyArray<ThinkingLevel> {
  if (levels.some((level) => !KNOWN_LEVELS.includes(level.id))) return levels;
  return levels.toSorted((a, b) => KNOWN_LEVELS.indexOf(a.id) - KNOWN_LEVELS.indexOf(b.id));
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The level facing the user at a (possibly fractional) dial position. */
export function dialLevelIndex(position: number, count: number): number {
  return clamp(Math.round(position), 0, count - 1);
}

/** Past either end the dial gives slightly instead of stopping dead or wrapping round. */
export function dialDisplayPosition(position: number, count: number): number {
  const nearest = clamp(position, 0, count - 1);
  const overshoot = clamp(position - nearest, -1, 1);
  return nearest + (overshoot * 0.5) / (1 + Math.abs(overshoot));
}

/** Silence after which the fingers, or a mouse wheel, have stopped. */
export const DIAL_SCROLL_QUIET_MS = 120;
/** Momentum ends in sparse single pixels, and a busy page can delay it further. */
const MOMENTUM_QUIET_MS = 300;

/** A mouse wheel arrives in separate notches; macOS reports a slow one as 4 pixels. */
const NOTCH_GAP_MS = 45;
const NOTCH_MIN_PIXELS = 4;
/** Firefox can report lines instead of pixels. */
const LINE_PIXELS = 16;

/**
 * Turning speed grows with the logarithm of finger speed, which keeps careful
 * and hard swipes both usable: an ordinary swipe is one level, a longer one more.
 */
const LEVELS_PER_SECOND = 1.6;
const SLOW_PIXELS_PER_MS = 0.15;

/** How far and for how long events must shrink before they count as momentum. */
const MOMENTUM_MIN_DROP_PIXELS = 3;
const MOMENTUM_FADE_MS = 60;
/** Real momentum fades about twice as fast as this. */
const MOMENTUM_DECAY_MS = 600;
/** Pixels beyond that decay which prove the fingers are back. */
const MOMENTUM_SPARE_PIXELS = 8;

/** Turning this far is deliberate, so it always reaches at least the next level. */
const MIN_DELIBERATE_TURN = 0.2;

/**
 * A scroll over the dial, as far as it has gone.
 *
 * A trackpad swipe reaches the page as two runs of events: the fingers, then a
 * second or more of momentum that macOS adds after they lift, usually several
 * times longer than the swipe. Nothing in an event says which run it belongs
 * to. Following both would carry the lightest swipe to the last level and keep
 * the dial moving long after the hand has stopped.
 *
 * Fingers give themselves away by never moving evenly: their pixels rise and
 * fall by about a third from one event to the next. Momentum only ever shrinks.
 */
export interface DialScroll {
  /** Where the dial is, in levels. */
  readonly position: number;
  /** Where it was when it started moving in this direction. */
  readonly origin: number;
  readonly direction: number;
  readonly at: number;
  /** Separate mouse-wheel notches so far, each moving exactly one level. */
  readonly notches: boolean;
  /** What a first notch already moved, if a swipe turns out to follow it. */
  readonly advance: number;
  /** Usual time between events; a busy page merges several into one. */
  readonly interval: number;
  /** Pixels per interval in the latest event. */
  readonly pixels: number;
  /** A run of events that has not grown. */
  readonly fading: {
    readonly since: number;
    readonly from: number;
    readonly lowest: number;
  } | null;
  /** The fingers have lifted and the dial rests until they return. */
  readonly momentum: {
    readonly at: number;
    readonly pixels: number;
    readonly excess: number;
  } | null;
}

/**
 * Follows normal scrolling: content moves with the wheel, and higher levels
 * sit below lower ones. With natural scrolling, fingers up is therefore the
 * same "turn it up" direction as dragging up.
 */
export function scrollDial(
  previous: DialScroll | null,
  event: { readonly deltaY: number; readonly deltaMode: number; readonly timeStamp: number },
  /** The level the dial rests on, or is about to. */
  dial: { readonly level: number; readonly count: number },
): DialScroll {
  const at = event.timeStamp;
  const direction = Math.sign(event.deltaY);
  const distance = Math.abs(event.deltaY) * (event.deltaMode === 0 ? 1 : LINE_PIXELS);
  const start: DialScroll = {
    position: dial.level,
    origin: dial.level,
    direction,
    at,
    notches: false,
    advance: 0,
    interval: 0,
    pixels: 0,
    fading: null,
    momentum: null,
  };
  const notch: DialScroll = {
    ...start,
    position: clamp(dial.level + direction, 0, dial.count - 1),
    notches: true,
    advance: 1,
  };

  const elapsed = previous ? Math.max(4, at - previous.at) : Number.POSITIVE_INFINITY;
  if (!previous || elapsed >= (previous.momentum ? MOMENTUM_QUIET_MS : DIAL_SCROLL_QUIET_MS)) {
    return distance >= NOTCH_MIN_PIXELS ? notch : start;
  }
  if (previous.notches && elapsed >= NOTCH_GAP_MS && distance >= NOTCH_MIN_PIXELS) return notch;

  const known = previous.interval > 0;
  const merged = known ? Math.max(1, Math.round(elapsed / previous.interval)) : 1;
  const interval = known
    ? previous.interval + (elapsed / merged - previous.interval) * 0.2
    : Math.min(elapsed, 17);
  const pixels = distance / merged;

  let last = previous;
  if (previous.momentum) {
    const { momentum } = previous;
    const expected = momentum.pixels * Math.exp((momentum.at - at) / MOMENTUM_DECAY_MS);
    const excess = Math.max(0, momentum.excess + (pixels - expected) * merged);
    if (direction === previous.direction && excess <= MOMENTUM_SPARE_PIXELS) {
      return {
        ...previous,
        position: dial.level,
        at,
        interval,
        momentum: { ...momentum, excess },
      };
    }
    last = start;
  }

  const onward = direction === last.direction;
  const lowest = last.fading?.lowest ?? last.pixels;
  // One pixel of slack: whole pixels cannot shrink perfectly evenly.
  const fading =
    onward && last.pixels > 0 && pixels <= lowest + 1
      ? {
          since: last.fading?.since ?? last.at,
          from: last.fading?.from ?? Math.max(last.pixels, pixels),
          lowest: Math.min(lowest, pixels),
        }
      : null;
  const lifted =
    fading && pixels <= fading.from - MOMENTUM_MIN_DROP_PIXELS
      ? Math.min(1, (at - fading.since) / MOMENTUM_FADE_MS)
      : 0;

  const speed = LEVELS_PER_SECOND * Math.log2(1 + distance / elapsed / SLOW_PIXELS_PER_MS);
  // Growing doubt about the fingers brings the dial to a stop instead of cutting it off.
  const turned = (Math.min(elapsed, 32) / 1000) * speed * (1 - lifted);
  const advance = onward ? last.advance : 0;
  const next: DialScroll = {
    position: clamp(
      last.position + direction * Math.max(0, turned - advance),
      // Keep only a little overshoot, so reversing at an end responds at once.
      -0.5,
      dial.count - 0.5,
    ),
    origin: onward ? last.origin : last.position,
    direction,
    at,
    notches: false,
    advance: Math.max(0, advance - turned),
    interval,
    pixels,
    fading,
    momentum: null,
  };
  return lifted < 1
    ? next
    : {
        ...next,
        position: dialRestingLevel(next, dial.count),
        momentum: { at, pixels, excess: 0 },
      };
}

/** The level a scroll ends on if nothing more arrives. */
export function dialRestingLevel(scroll: DialScroll, count: number): number {
  const nearest = Math.round(scroll.position);
  const moved = scroll.position - scroll.origin;
  const reachesNext = nearest === scroll.origin && Math.abs(moved) >= MIN_DELIBERATE_TURN;
  return dialLevelIndex(reachesNext ? nearest + Math.sign(moved) : nearest, count);
}

/**
 * Treats the rest of a scroll as momentum. It was meant for something the dial
 * no longer shows, such as the chat that was open when the swipe began.
 */
export function abandonDialScroll(scroll: DialScroll): DialScroll {
  return {
    ...scroll,
    momentum: scroll.momentum ?? { at: scroll.at, pixels: scroll.pixels, excess: 0 },
  };
}

const DRAG_PIXELS_PER_LEVEL = 20;

export function turnDialByDrag(startPosition: number, upwardPixels: number): number {
  return startPosition + upwardPixels / DRAG_PIXELS_PER_LEVEL;
}
