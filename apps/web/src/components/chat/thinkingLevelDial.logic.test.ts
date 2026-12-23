import { describe, expect, it } from "vitest";

import {
  abandonDialScroll,
  dialDisplayPosition,
  dialLevelIndex,
  dialRestingLevel,
  type DialScroll,
  orderThinkingLevels,
  scrollDial,
  turnDialByDrag,
} from "./thinkingLevelDial.logic";

const levels = (...ids: string[]) => ids.map((id) => ({ id, label: id }));

describe("orderThinkingLevels", () => {
  it("sorts a provider that lists its highest effort first", () => {
    expect(orderThinkingLevels(levels("xhigh", "high", "medium", "low"))).toEqual(
      levels("low", "medium", "high", "xhigh"),
    );
  });

  it("keeps the provider's order when any level is unfamiliar", () => {
    const custom = levels("high", "turbo", "low");
    expect(orderThinkingLevels(custom)).toBe(custom);
  });
});

interface Wheel {
  readonly at: number;
  readonly deltaY: number;
  readonly deltaMode?: number;
}

/** Scrolls over a dial of six levels and returns every state it went through. */
function play(level: number, events: ReadonlyArray<Wheel>, from: DialScroll | null = null) {
  const states: DialScroll[] = [];
  let scroll = from;
  let resting = level;
  for (const { at, deltaY, deltaMode = 0 } of events) {
    scroll = scrollDial(scroll, { deltaY, deltaMode, timeStamp: at }, { level: resting, count: 6 });
    resting = dialRestingLevel(scroll, 6);
    states.push(scroll);
  }
  return { level: resting, states };
}

// Trackpads report about every 8 ms. Fingers wobble; momentum only shrinks.
const WOBBLE = [1, 1.25, 0.85, 1, 0.9, 1.15, 1.1, 0.65, 1.35, 0.8];
const fingers = (pixelsPerMs: number, ms: number, start = 0): Wheel[] =>
  Array.from({ length: Math.round(ms / 8) }, (_, index) => ({
    at: start + index * 8,
    deltaY: index === 0 ? 1 : Math.round(pixelsPerMs * 8 * WOBBLE[index % WOBBLE.length]!),
  }));
const momentum = (pixelsPerMs: number, start: number): Wheel[] =>
  Array.from({ length: 180 }, (_, index) => ({
    at: start + index * 8,
    deltaY: Math.round(pixelsPerMs * 8 * Math.exp((-index * 8) / 300)),
  })).filter((event) => event.deltaY > 0);
/** An ordinary swipe: 100 ms of fingers, then momentum about three times as long. */
const swipe = (start = 0) => [...fingers(5, 96, start), ...momentum(5, start + 96)];

describe("scrollDial", () => {
  it.each([
    ["a pixel-mode notch", { deltaY: 100, at: 0 }],
    ["the smallest macOS mouse notch", { deltaY: 4, at: 0 }],
    ["a line-mode notch", { deltaY: 3, at: 0, deltaMode: 1 }],
  ])("moves exactly one level for %s", (_name, event) => {
    expect(play(1, [event]).level).toBe(2);
    expect(play(1, [{ ...event, deltaY: -event.deltaY }]).level).toBe(0);
  });

  it("moves one level per separate notch and stops at the ends", () => {
    const notches = [0, 90, 180].map((at) => ({ at, deltaY: 120 }));
    expect(play(0, notches).level).toBe(3);
    expect(play(4, notches).level).toBe(5);
  });

  it("moves one level for an ordinary swipe and rests while its momentum still arrives", () => {
    const events = swipe();
    const { level, states } = play(0, events);
    expect(level).toBe(1);
    const rested = states.findIndex((state) => state.momentum !== null);
    expect(events[rested]!.at).toBeLessThan(96 + 150);
    expect(events.at(-1)!.at).toBeGreaterThan(1_000);
    expect(states.slice(rested).every((state) => state.position === 1)).toBe(true);
  });

  it("keeps following uneven fingers for as long as they move", () => {
    const { level, states } = play(0, fingers(1, 1_000));
    expect(states.every((state) => state.momentum === null)).toBe(true);
    expect(level).toBeGreaterThanOrEqual(3);
  });

  it("answers a second swipe, or one the other way, during the first one's momentum", () => {
    const interrupted = swipe().filter((event) => event.at < 400);
    expect(play(0, [...interrupted, ...swipe(410)]).level).toBe(2);
    const back = swipe(410).map(({ at, deltaY }) => ({ at, deltaY: -deltaY }));
    expect(play(2, [...interrupted, ...back]).level).toBe(2);
  });

  it("does not mistake momentum merged by a busy page for a mouse notch", () => {
    const events = swipe();
    const stalled = events.filter((event) => event.at >= 300 && event.at < 480);
    const merged = {
      at: stalled.at(-1)!.at,
      deltaY: stalled.reduce((sum, event) => sum + event.deltaY, 0),
    };
    expect(
      play(0, [
        ...events.filter((event) => event.at < 300),
        merged,
        ...events.filter((event) => event.at >= 480),
      ]).level,
    ).toBe(1);
  });

  it("returns from a slight touch but reaches the next level from a deliberate one", () => {
    expect(play(2, fingers(0.1, 64)).level).toBe(2);
    expect(play(2, fingers(0.5, 104)).level).toBe(3);
  });

  it("does not let the rest of an abandoned swipe turn another dial", () => {
    const { states } = play(0, fingers(5, 96));
    expect(play(3, momentum(5, 96), abandonDialScroll(states.at(-1)!)).level).toBe(3);
  });

  it("turns another dial by a notch from its own level", () => {
    const { states } = play(4, [{ at: 0, deltaY: 100 }]);
    const abandoned = abandonDialScroll(states.at(-1)!);
    expect(play(0, [{ at: 200, deltaY: 100 }], abandoned).level).toBe(1);
  });
});

describe("dial positions", () => {
  it("turns up when dragged up", () => {
    expect(turnDialByDrag(1, 40)).toBe(3);
    expect(turnDialByDrag(1, -20)).toBe(0);
  });

  it("gives a bounded amount past either end and never wraps round", () => {
    expect(dialDisplayPosition(2.4, 5)).toBe(2.4);
    expect(dialDisplayPosition(40, 5)).toBe(4.25);
    expect(dialDisplayPosition(-40, 5)).toBe(-0.25);
    expect(dialLevelIndex(40, 5)).toBe(4);
    expect(dialLevelIndex(-40, 5)).toBe(0);
  });
});
