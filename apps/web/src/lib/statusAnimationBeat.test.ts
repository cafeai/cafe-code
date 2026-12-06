import { describe, expect, it } from "vitest";

import {
  alignStatusAnimation,
  beatAlignedStartTime,
  startStatusAnimationBeat,
  STATUS_BEAT_MS,
  type StatusBeatAnimation,
  type StatusBeatHost,
} from "./statusAnimationBeat";

function beatsFromOrigin(timeMs: number): number {
  return timeMs / STATUS_BEAT_MS;
}

function expectOnBeat(timeMs: number): void {
  const beats = beatsFromOrigin(timeMs);
  expect(Math.abs(beats - Math.round(beats))).toBeLessThan(1e-6);
}

interface FakeAnimation extends StatusBeatAnimation {
  startTime: unknown;
  playState: string;
  pending: boolean;
  settle: () => void;
  cancel: () => void;
}

function fakeAnimation(
  animationName: string,
  startTime: number | null,
  options: { delay?: number; playState?: string; pending?: boolean } = {},
): FakeAnimation {
  let settle!: () => void;
  let cancel!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    settle = resolve;
    cancel = () => reject(new Error("cancelled"));
  });
  return {
    animationName,
    playState: options.playState ?? "running",
    pending: options.pending ?? false,
    ready,
    startTime,
    effect: { getComputedTiming: () => ({ delay: options.delay ?? 0 }) },
    settle,
    cancel,
  };
}

function fakeHost(animations: FakeAnimation[]) {
  const frames: Array<() => void> = [];
  let startListener: ((animationName: string) => void) | null = null;
  let resumeListener: (() => void) | null = null;
  const cancelled: number[] = [];
  const host: StatusBeatHost = {
    getAnimations: () => animations,
    addAnimationStartListener: (listener) => {
      startListener = listener;
      return () => {
        startListener = null;
      };
    },
    observeResume: (listener) => {
      resumeListener = listener;
      return () => {
        resumeListener = null;
      };
    },
    requestFrame: (callback) => frames.push(callback),
    cancelFrame: (handle) => {
      cancelled.push(handle);
    },
  };
  return {
    host,
    cancelled,
    pendingFrames: () => frames.length,
    runFrame: () => {
      const callback = frames.shift();
      callback?.();
    },
    animationStarted: (animationName: string) => startListener?.(animationName),
    resumed: () => resumeListener?.(),
    listening: () => startListener !== null || resumeListener !== null,
  };
}

describe("beatAlignedStartTime", () => {
  it("moves a start back to the previous beat, by less than one beat", () => {
    for (const start of [0, 1, 17.3, 41.6, 41.7, 999.9, 123456.789]) {
      const aligned = beatAlignedStartTime(start, 0);
      expectOnBeat(aligned);
      expect(aligned).toBeLessThanOrEqual(start + 1e-6);
      expect(start - aligned).toBeLessThan(STATUS_BEAT_MS);
    }
  });

  it("puts the end of the delay on a beat, not the start time itself", () => {
    // The working dots are delayed 200 ms and 400 ms; their first step comes
    // when the delay ends. A negative delay (the skeleton) works the same way.
    for (const delay of [200, 400, -1000]) {
      const aligned = beatAlignedStartTime(5000.4, delay);
      expectOnBeat(aligned + delay);
      expect(5000.4 - aligned).toBeLessThan(STATUS_BEAT_MS);
    }
  });

  it("leaves an aligned start where it is, however often it is applied", () => {
    let start = beatAlignedStartTime(98765.4321, 200);
    for (let pass = 0; pass < 50; pass += 1) {
      const next = beatAlignedStartTime(start, 200);
      expect(Math.abs(next - start)).toBeLessThan(1e-6);
      start = next;
    }
  });
});

describe("alignStatusAnimation", () => {
  it("aligns a running animation and reports the change", () => {
    const animation = fakeAnimation("spin", 1010);
    expect(alignStatusAnimation(animation)).toBe(true);
    expectOnBeat(animation.startTime as number);
    expect(alignStatusAnimation(animation)).toBe(false);
  });

  it("never gives a paused or unsettled animation a start time", () => {
    // Setting a start time on a paused animation would resume it.
    const paused = fakeAnimation("spin", 1010, { playState: "paused" });
    const pending = fakeAnimation("spin", 1010, { pending: true });
    const unresolved = fakeAnimation("spin", null);
    for (const animation of [paused, pending, unresolved]) {
      const before = animation.startTime;
      expect(alignStatusAnimation(animation)).toBe(false);
      expect(animation.startTime).toBe(before);
    }
  });
});

describe("startStatusAnimationBeat", () => {
  it("aligns the status loops that are already running and leaves other animations alone", () => {
    const spinner = fakeAnimation("spin", 1010);
    const stars = fakeAnimation("cafe-sidebar-star-drift", 2020.5);
    const dialogEnter = fakeAnimation("cafe-enter-rise", 3030.3);
    const fake = fakeHost([spinner, stars, dialogEnter]);

    const stop = startStatusAnimationBeat(fake.host);
    expect(fake.pendingFrames()).toBe(1);
    fake.runFrame();

    expectOnBeat(spinner.startTime as number);
    expectOnBeat(stars.startTime as number);
    expect(dialogEnter.startTime).toBe(3030.3);
    stop();
  });

  it("does one pass per frame when several loops start together", () => {
    const first = fakeAnimation("spin", 10);
    const second = fakeAnimation("pulse", 20);
    const fake = fakeHost([first, second]);
    const stop = startStatusAnimationBeat(fake.host);
    fake.runFrame();

    first.startTime = 5010;
    second.startTime = 5020;
    fake.animationStarted("spin");
    fake.animationStarted("pulse");
    fake.animationStarted("cafe-enter-rise");
    expect(fake.pendingFrames()).toBe(1);
    fake.runFrame();

    expectOnBeat(first.startTime as number);
    expectOnBeat(second.startTime as number);
    stop();
  });

  it("ignores animations that are not status loops", () => {
    const fake = fakeHost([fakeAnimation("spin", 0)]);
    const stop = startStatusAnimationBeat(fake.host);
    fake.runFrame();
    fake.animationStarted("cafe-enter-rise");
    expect(fake.pendingFrames()).toBe(0);
    stop();
  });

  it("waits for an animation's start time to settle before aligning it", async () => {
    const spinner = fakeAnimation("spin", null, { pending: true });
    const fake = fakeHost([spinner]);
    const stop = startStatusAnimationBeat(fake.host);
    fake.runFrame();
    expect(spinner.startTime).toBeNull();

    spinner.pending = false;
    spinner.startTime = 7007;
    spinner.settle();
    await spinner.ready;
    await Promise.resolve();

    expectOnBeat(spinner.startTime as number);
    stop();
  });

  it("aligns again after a paused loop resumes", async () => {
    const stars = fakeAnimation("cafe-sidebar-star-drift", 1000, { playState: "paused" });
    const fake = fakeHost([stars]);
    const stop = startStatusAnimationBeat(fake.host);
    fake.runFrame();
    expect(stars.startTime).toBe(1000);

    // Resuming keeps the animation's progress, which moves its start time off
    // the beat. The browser reports it pending until the next frame.
    stars.playState = "running";
    stars.pending = true;
    stars.startTime = null;
    fake.resumed();
    fake.runFrame();
    stars.pending = false;
    stars.startTime = 9013.7;
    stars.settle();
    await stars.ready;
    await Promise.resolve();

    expectOnBeat(stars.startTime as number);
    stop();
  });

  it("stops listening and never writes after cleanup", async () => {
    const spinner = fakeAnimation("spin", null, { pending: true });
    const fake = fakeHost([spinner]);
    const stop = startStatusAnimationBeat(fake.host);
    fake.runFrame();
    fake.animationStarted("spin");
    expect(fake.pendingFrames()).toBe(1);

    stop();
    expect(fake.listening()).toBe(false);
    expect(fake.cancelled).toHaveLength(1);

    spinner.pending = false;
    spinner.startTime = 7007;
    spinner.settle();
    await spinner.ready;
    await Promise.resolve();
    expect(spinner.startTime).toBe(7007);

    // A frame that was already queued does nothing either.
    fake.runFrame();
    expect(spinner.startTime).toBe(7007);
  });

  it("drops an animation that is cancelled before it starts", async () => {
    const spinner = fakeAnimation("spin", null, { pending: true });
    const fake = fakeHost([spinner]);
    const stop = startStatusAnimationBeat(fake.host);
    fake.runFrame();
    spinner.cancel();
    await spinner.ready.catch(() => {});
    await Promise.resolve();
    expect(spinner.startTime).toBeNull();
    stop();
  });
});
