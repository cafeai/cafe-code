import { useLayoutEffect, useRef } from "react";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import {
  createPaperSun,
  paperSunFamilies,
  type LandscapeWeights,
  type PaperSunFamily,
} from "./ClaudePaperSunArt";

interface SceneProps {
  readonly family: PaperSunFamily | "other";
  /** Relative position within the current account's offered stops. */
  readonly effort: number;
  readonly fast: boolean;
  /** A settings sample owns a single frame, with no running animation. */
  readonly still?: boolean;
}

type Target = {
  family: PaperSunFamily;
  effort: number;
  fast: boolean;
  still: boolean;
};

function targetFor(
  family: SceneProps["family"],
  effort: number,
  fast: boolean,
  still: boolean,
): Target {
  return {
    // The artwork fallback has no effect on model identity or provider behavior.
    family: family === "other" ? "opus" : family,
    effort: Number.isFinite(effort) ? Math.max(0, Math.min(1, effort)) : 0.5,
    fast,
    still,
  };
}

// Two cascaded exponential filters give a critically damped response. Solve
// both at the frame interval rather than taking a fixed step per frame. The
// inner state carries the velocity through reversals while dragging.
function transition(start: number) {
  let inner = start;
  let outer = start;
  return (goal: number, step: number, decay: number) => {
    if (decay === 0 || (Math.abs(inner - goal) < 0.0001 && Math.abs(outer - goal) < 0.0001)) {
      inner = goal;
      outer = goal;
    } else {
      outer = goal + (outer - goal + (inner - goal) * step) * decay;
      inner = goal + (inner - goal) * decay;
    }
    return Math.max(0, Math.min(1, outer));
  };
}

/** One animation owner per visible canvas. The React inputs are read-only:
 * no frame or decorative transition can commit a model, effort or Fast mode. */
function mount(canvas: HTMLCanvasElement, initial: Target) {
  const paint = canvas.getContext("2d");
  if (!paint) return;
  const context = paint;
  let target = initial;
  const power = transition(initial.effort);
  const speed = transition(Number(initial.fast));
  const weights: LandscapeWeights = { haiku: 0, sonnet: 0, opus: 0, fable: 0 };
  const fades = paperSunFamilies.map((family) => ({
    family,
    advance: transition(Number(family === initial.family)),
  }));
  let tint = getComputedStyle(canvas).color;
  let render: ReturnType<typeof createPaperSun> | undefined;
  let frame: number | undefined;
  let previous: number | undefined;
  let phase = 0;
  let changing = true;
  let focused = document.hasFocus();
  let inView = false;
  let hasSize = false;
  let retired = false;

  function schedule() {
    if (!retired && hasSize && inView && !document.hidden && frame === undefined) {
      frame = requestAnimationFrame(tick);
    }
  }

  function tick(now: number) {
    frame = undefined;
    if (retired || !inView || !hasSize || document.hidden) return;
    const animate = focused && !target.still;
    const elapsed = previous === undefined ? 0 : Math.min(0.06, (now - previous) / 1000);
    // Keep the responsive cadence through a scrub. Once settled, slower
    // clouds and ripples need fewer frames, even on a high refresh display.
    if (animate && previous !== undefined && elapsed < (changing ? 0.015 : 0.031)) {
      schedule();
      return;
    }
    previous = now;
    const step = elapsed * 22;
    const decay = animate ? Math.exp(-step) : 0;
    const effort = power(target.effort, step, decay);
    const fast = speed(Number(target.fast), step, decay);
    changing = effort !== target.effort || fast !== Number(target.fast);
    for (const { family, advance } of fades) {
      const goal = Number(family === target.family);
      weights[family] = advance(goal, step, decay);
      if (weights[family] !== goal) changing = true;
    }
    // Advance the clock rather than multiplying absolute time by Fast mode.
    // A toggle can never jump the moon, clouds or emblem to another position.
    if (animate) phase += elapsed * (1 + 1.3 * fast);
    render ??= createPaperSun(context);
    render(effort, weights, phase, tint);
    if (animate) schedule();
  }
  function invalidate() {
    changing = true;
    schedule();
  }
  function visibilityChanged() {
    if (retired) return;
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
    hasSize = width > 0 && height > 0;
    if (!hasSize) return;
    // Cap both axes independently of user zoom, theme and display scale.
    const ratio = Math.min(window.devicePixelRatio || 1, 2, 1024 / width, 640 / height);
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    invalidate();
  }

  // Wait for the first intersection before allocating the illustrated plates.
  // A collapsed settings section and an off-screen preview do no drawing work.
  const visibility = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (entry && entry.isIntersecting !== inView) {
      inView = entry.isIntersecting;
      visibilityChanged();
    }
  });
  const size = new ResizeObserver(resize);
  const theme = new MutationObserver(() => {
    if (retired) return;
    const color = getComputedStyle(canvas).color;
    if (color !== tint) {
      tint = color;
      invalidate();
    }
  });
  theme.observe(document.documentElement, { attributeFilter: ["class", "style"] });
  size.observe(canvas);
  visibility.observe(canvas);
  document.addEventListener("visibilitychange", visibilityChanged);
  window.addEventListener("focus", visibilityChanged);
  window.addEventListener("blur", visibilityChanged);
  window.addEventListener("resize", resize);
  resize();
  return {
    update(input: Target) {
      target = input;
      invalidate();
    },
    dispose() {
      retired = true;
      visibility.disconnect();
      size.disconnect();
      theme.disconnect();
      document.removeEventListener("visibilitychange", visibilityChanged);
      window.removeEventListener("focus", visibilityChanged);
      window.removeEventListener("blur", visibilityChanged);
      window.removeEventListener("resize", resize);
      if (frame !== undefined) cancelAnimationFrame(frame);
      render = undefined;
    },
  };
}

export function ClaudePaperSunScene({ family, effort, fast, still = false }: SceneProps) {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const freeze = still || reduced;
  const initial = useRef(targetFor(family, effort, fast, freeze));
  const canvas = useRef<HTMLCanvasElement>(null);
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
  useLayoutEffect(() => {
    scene.current?.update(targetFor(family, effort, fast, freeze));
  }, [family, effort, fast, freeze]);
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 size-full text-primary"
    />
  );
}
