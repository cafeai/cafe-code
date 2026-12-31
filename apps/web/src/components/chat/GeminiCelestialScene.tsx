import { useLayoutEffect, useRef } from "react";
import { createTwinSuns, type SunWeights } from "./GeminiCelestialArt";
import { geminiCelestialPalette, type GeminiCelestialFamily } from "./geminiCelestial.logic";

type SceneProps = {
  readonly family: GeminiCelestialFamily;
  readonly effort: number;
  readonly reducedMotion: boolean;
};

const families = Object.keys(geminiCelestialPalette) as GeminiCelestialFamily[];
const clamp = (value: number) => Math.max(0, Math.min(1, value));

/** A critically damped spring evaluated at the real frame interval. Keeping
 * velocity across retargets avoids a hitch when scrubbing back and forth.
 * Each family has its own weight: Neon to Flash never passes through Carbon. */
function channel(initial: number) {
  let value = initial;
  let velocity = 0;
  return (target: number, elapsed: number, animate: boolean) => {
    const offset = value - target;
    if (!animate || (Math.abs(offset) < 0.0008 && Math.abs(velocity) < 0.01)) {
      value = target;
      velocity = 0;
    } else {
      const rate = 19;
      const slope = velocity + rate * offset;
      const decay = Math.exp(-rate * elapsed);
      value = target + (offset + slope * elapsed) * decay;
      velocity = (velocity - rate * slope * elapsed) * decay;
    }
    return clamp(value);
  };
}

/** One owner for the lifetime of an open picker. All motion stays local to
 * the canvas, independent of React, selection persistence and provider IO. */
function mount(canvas: HTMLCanvasElement, initial: SceneProps) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const paint = ctx;
  const weights: SunWeights = { neon: 0, carbon: 0, argon: 0, hydrogen: 0, helium: 0, flash: 0 };
  const transitions = families.map((family) => ({
    family,
    advance: channel(Number(family === initial.family)),
  }));
  const energy = channel(clamp(initial.effort));
  let target = initial;
  let draw: ReturnType<typeof createTwinSuns> | undefined;
  let frame: number | undefined;
  let previous: number | undefined;
  let tint = getComputedStyle(canvas).color;
  let focused = document.hasFocus();
  let inView = true;
  let retired = false;
  let dirty = true;
  let moving = false;

  function schedule() {
    if (!retired && inView && !document.hidden && frame === undefined) {
      frame = requestAnimationFrame(tick);
    }
  }

  function tick(now: number) {
    frame = undefined;
    if (retired || !inView || document.hidden) return;
    const animate = focused && !target.reducedMotion;
    const elapsed = previous === undefined ? 0 : Math.min(0.06, (now - previous) / 1000);
    // Keep enough samples to follow a drag, then halve the work while the
    // stars rotate quietly. Do not scale rendering cost with display Hz.
    if (animate && previous !== undefined && elapsed < (moving || dirty ? 0.015 : 0.031)) {
      schedule();
      return;
    }
    dirty = false;
    previous = now;
    const goal = clamp(target.effort);
    const effort = energy(goal, elapsed, animate);
    moving = effort !== goal;
    for (const { family, advance } of transitions) {
      const selected = Number(family === target.family);
      weights[family] = advance(selected, elapsed, animate);
      if (weights[family] !== selected) moving = true;
    }
    // Defer procedural textures until a visible frame actually needs them.
    draw ??= createTwinSuns(paint);
    draw(animate ? elapsed : 0, effort, weights, tint);
    if (animate) schedule();
  }

  function invalidate() {
    dirty = true;
    schedule();
  }

  function resume() {
    // No catch-up rotation or hidden animation after switching windows.
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    previous = undefined;
    focused = document.hasFocus();
    invalidate();
  }

  function resize() {
    if (retired) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    // Preserve circular stars at all UI scales. Bound the backing store even
    // on very high DPI displays or when a custom theme stretches the panel.
    const scale = Math.min(window.devicePixelRatio || 1, 2, 960 / width, 640 / height);
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    invalidate();
  }

  const visibility = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (!retired && entry && entry.isIntersecting !== inView) {
      inView = entry.isIntersecting;
      resume();
    }
  });
  const size = new ResizeObserver(resize);
  const theme = new MutationObserver(() => {
    // Read resolved accent ink only when a theme changes, including when a
    // reduced-motion sky is showing one still frame.
    if (retired) return;
    const color = getComputedStyle(canvas).color;
    if (tint === color) return;
    tint = color;
    invalidate();
  });
  theme.observe(document.documentElement, { attributeFilter: ["class", "style"] });
  size.observe(canvas);
  visibility.observe(canvas);
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("focus", resume);
  window.addEventListener("blur", resume);
  resize();
  return {
    update(props: SceneProps) {
      target = props;
      invalidate();
    },
    dispose() {
      retired = true;
      visibility.disconnect();
      size.disconnect();
      theme.disconnect();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("blur", resume);
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
}

export function GeminiCelestialScene(props: SceneProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const initial = useRef(props);
  const scene = useRef<ReturnType<typeof mount>>(undefined);
  useLayoutEffect(() => {
    if (!canvas.current) return;
    const owner = mount(canvas.current, initial.current);
    scene.current = owner;
    return () => {
      owner?.dispose();
      scene.current = undefined;
    };
  }, []);
  const { family, effort, reducedMotion } = props;
  useLayoutEffect(() => {
    scene.current?.update({ family, effort, reducedMotion });
  }, [family, effort, reducedMotion]);
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 size-full"
    />
  );
}
