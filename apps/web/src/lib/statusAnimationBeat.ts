import {
  CAFE_BACKGROUND_ANIMATIONS_ATTRIBUTE,
  CAFE_DOCUMENT_VISIBILITY_ATTRIBUTE,
  CAFE_WINDOW_FOCUS_ATTRIBUTE,
} from "../documentVisibility";
import { CAFE_POWER_SOURCE_ATTRIBUTE } from "./powerSource";
import { CAFE_SIDEBAR_STARS_ATTRIBUTE } from "../themeAccent";

/**
 * Lines every looping status animation up on one shared beat.
 *
 * The recurring indicators in index.css (spinners, pulsing dots, the skeleton
 * shimmer, the sidebar stars) are stepped: each changes at most 24 times a
 * second. On its own that is not enough. A CSS animation starts counting from
 * the moment its element appeared, so two indicators mounted a few
 * milliseconds apart step at different instants, and the window has to draw a
 * frame for each. Three spinners, the working dots and the stars measured
 * 100-120 frames a second on a 120 Hz display even though no single one of
 * them changed more than 60 times a second.
 *
 * Moving each animation's start time back to the previous beat (at most 1/24 s,
 * which nobody can see) makes all of them step at the same instants. The
 * window then draws once per beat however many indicators are visible.
 *
 * This is presentation only. It never starts, pauses or finishes an animation;
 * CSS still owns which animations exist and whether they are running.
 */
export const STATUS_BEAT_HZ = 24;
export const STATUS_BEAT_MS = 1000 / STATUS_BEAT_HZ;

/**
 * Keyframe names of the stepped loops that share the beat. A loop belongs
 * here only if every one of its steps lasts a whole number of beats; see the
 * step counts beside `--animate-spin` and the star keyframes in index.css.
 */
export const STATUS_BEAT_ANIMATION_NAMES: ReadonlySet<string> = new Set([
  "spin",
  "pulse",
  "ping",
  "skeleton",
  "cafe-status-bounce",
  "cafe-thread-group-pulse",
  "cafe-sidebar-star-drift",
  "cafe-sidebar-star-fade",
  "cafe-corner-sparkle",
  "cafe-rail-breathe",
  "cafe-rail-watch",
  "cafe-rail-dream",
  "cafe-rail-twinkle",
]);

function usesStatusBeat(name: string): boolean {
  return STATUS_BEAT_ANIMATION_NAMES.has(name) || /^cafe-plugin-(app|preview)-\d+-\d+$/.test(name);
}

/**
 * Attribute changes that can resume a paused loop. A resumed animation keeps
 * its progress, so its steps no longer fall on the beat until it is aligned
 * again. `data-collapsible` is the sidebar reopening, which resumes its stars.
 */
const RESUME_ATTRIBUTES = [
  CAFE_DOCUMENT_VISIBILITY_ATTRIBUTE,
  CAFE_WINDOW_FOCUS_ATTRIBUTE,
  CAFE_BACKGROUND_ANIMATIONS_ATTRIBUTE,
  CAFE_SIDEBAR_STARS_ATTRIBUTE,
  CAFE_POWER_SOURCE_ATTRIBUTE,
  "data-collapsible",
] as const;

/** Start times closer than this to a beat are already aligned. */
const ALIGNED_TOLERANCE_MS = 0.01;

/**
 * The latest start time at or before `startTime` that puts the animation's
 * first step on a beat. Steps are counted from the end of the delay, so the
 * delay is part of the sum. The small bias keeps a value that is already on a
 * beat from being rounded down a whole beat by floating-point error, which
 * would otherwise shift the animation again on every pass.
 */
export function beatAlignedStartTime(startTime: number, delayMs: number): number {
  const beat = Math.floor((startTime + delayMs) / STATUS_BEAT_MS + 1e-6);
  return beat * STATUS_BEAT_MS - delayMs;
}

/** The parts of a CSS animation this module reads and writes. */
export interface StatusBeatAnimation {
  readonly animationName?: unknown;
  readonly playState: string;
  readonly pending: boolean;
  readonly ready: Promise<unknown>;
  startTime: unknown;
  readonly effect: { getComputedTiming(): { delay?: number | undefined } } | null;
}

function isStatusBeatAnimation(animation: StatusBeatAnimation): boolean {
  return typeof animation.animationName === "string" && usesStatusBeat(animation.animationName);
}

/**
 * Moves one running animation onto the beat. Paused animations are left alone:
 * giving a paused animation a start time would resume it. Returns whether the
 * start time changed.
 */
export function alignStatusAnimation(animation: StatusBeatAnimation): boolean {
  if (animation.playState !== "running" || animation.pending) return false;
  const startTime = animation.startTime;
  if (typeof startTime !== "number" || !Number.isFinite(startTime)) return false;
  const delay = animation.effect?.getComputedTiming().delay ?? 0;
  const aligned = beatAlignedStartTime(startTime, Number.isFinite(delay) ? delay : 0);
  if (Math.abs(aligned - startTime) < ALIGNED_TOLERANCE_MS) return false;
  animation.startTime = aligned;
  return true;
}

export interface StatusBeatHost {
  /** Running animations in the document. Reading them flushes pending styles. */
  readonly getAnimations: () => readonly StatusBeatAnimation[];
  readonly addAnimationStartListener: (listener: (animationName: string) => void) => () => void;
  /** Calls back when an attribute in {@link RESUME_ATTRIBUTES} changes. */
  readonly observeResume: (listener: () => void) => () => void;
  readonly requestFrame: (callback: () => void) => number;
  readonly cancelFrame: (handle: number) => void;
}

function browserStatusBeatHost(documentRef: Document, windowRef: Window): StatusBeatHost {
  return {
    getAnimations: () => documentRef.getAnimations() as unknown as readonly StatusBeatAnimation[],
    addAnimationStartListener: (listener) => {
      const onStart = (event: AnimationEvent) => listener(event.animationName);
      // Capture: animation events from pseudo-elements and deep rows all pass
      // through the document.
      documentRef.addEventListener("animationstart", onStart, true);
      return () => documentRef.removeEventListener("animationstart", onStart, true);
    },
    observeResume: (listener) => {
      const observer = new MutationObserver(listener);
      observer.observe(documentRef.documentElement, {
        attributes: true,
        attributeFilter: [...RESUME_ATTRIBUTES],
        subtree: true,
      });
      return () => observer.disconnect();
    },
    requestFrame: (callback) => windowRef.requestAnimationFrame(callback),
    cancelFrame: (handle) => windowRef.cancelAnimationFrame(handle),
  };
}

/**
 * Keeps the document's status loops on the beat until the returned cleanup
 * runs. Work happens only when a loop starts or may have resumed, coalesced to
 * one pass per frame; nothing runs while the indicators simply keep going.
 */
export function startStatusAnimationBeat(host?: StatusBeatHost): () => void {
  if (host === undefined) {
    if (typeof document === "undefined" || typeof document.getAnimations !== "function") {
      return () => {};
    }
    host = browserStatusBeatHost(document, window);
  }
  const beatHost = host;
  let disposed = false;
  let frame: number | null = null;
  // Animations whose start time the browser has not settled yet. Each is
  // aligned once, when its `ready` promise resolves.
  const waiting = new WeakSet<StatusBeatAnimation>();

  const alignWhenReady = (animation: StatusBeatAnimation) => {
    if (waiting.has(animation)) return;
    waiting.add(animation);
    animation.ready.then(
      () => {
        waiting.delete(animation);
        if (!disposed) alignStatusAnimation(animation);
      },
      // The animation was cancelled or replaced before it started.
      () => waiting.delete(animation),
    );
  };

  const alignAll = () => {
    frame = null;
    if (disposed) return;
    for (const animation of beatHost.getAnimations()) {
      if (!isStatusBeatAnimation(animation)) continue;
      if (animation.pending) alignWhenReady(animation);
      else alignStatusAnimation(animation);
    }
  };

  const schedule = () => {
    if (disposed || frame !== null) return;
    frame = beatHost.requestFrame(alignAll);
  };

  const removeStartListener = beatHost.addAnimationStartListener((animationName) => {
    if (usesStatusBeat(animationName)) schedule();
  });
  const stopObserving = beatHost.observeResume(schedule);
  // Loops that were already running before this started.
  schedule();

  return () => {
    disposed = true;
    removeStartListener();
    stopObserving();
    if (frame !== null) beatHost.cancelFrame(frame);
    frame = null;
  };
}
