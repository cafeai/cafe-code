import { useLayoutEffect, useRef } from "react";

import { ART_SIZE, createSceneArt, starField } from "./CelestialSceneArt";
import type { CelestialFamily } from "./celestialPicker.logic";

type SceneProps = {
  readonly family: CelestialFamily;
  readonly previous: CelestialFamily | null;
  readonly next: CelestialFamily | null;
  readonly effort: number;
  readonly persistent: boolean;
  readonly reducedMotion: boolean;
};

function clamp(x: number) {
  return Math.max(0, Math.min(1, x));
}

// Exponential damping keeps a drag reversible mid-animation. Snap the final
// fraction so a settled object doesn't keep invalidating its raster forever.
function approach(from: number, to: number, rate: number) {
  const value = from + (to - from) * rate;
  return Math.abs(value - to) < 0.0008 ? to : value;
}

function drawBody(
  ctx: CanvasRenderingContext2D,
  image: HTMLCanvasElement,
  size: number,
  orbit: number,
  clock: number,
) {
  if (orbit < 0.4) {
    const shrinking = size * (1 - orbit * 2.35);
    ctx.drawImage(image, -shrinking / 2, -shrinking / 2, shrinking, shrinking);
    return;
  }
  // Persistent first collapses the disk to a point. The repeated body unfurls
  // along a figure eight with a dim far arm passing behind the bright one.
  const unfolding = (orbit - 0.4) / 0.6;
  const spread = unfolding * unfolding * (3 - 2 * unfolding);
  const radius = size * 0.37 * spread;
  for (let i = 0; i < 32; ++i) {
    const angle = (i * Math.PI) / 16 + clock * 0.7 + (1 - spread);
    const x = Math.sin(angle) * radius;
    const y = Math.sin(angle * 2) * radius * 0.46;
    const depth = (1 + Math.cos(angle)) / 2;
    const width = size * (0.062 + depth * 0.027);
    ctx.globalAlpha = 0.45 + 0.55 * depth;
    ctx.drawImage(image, x - width / 2, y - width / 2, width, width);
  }
}

type Body = {
  position: number;
  level: number;
  orbit: number;
  clock: number;
};

/** One local owner per open menu. It never writes React or composer state. */
function mountScene(canvas: HTMLCanvasElement, initial: SceneProps) {
  const surface = canvas.getContext("2d");
  if (!surface) return;
  const ctx = surface;
  const art = createSceneArt();
  const stars = starField(getComputedStyle(canvas).color);
  const bodies = new Map<CelestialFamily, Body>();
  let target = initial;
  let frame: number | undefined;
  let lastTick: number | undefined;
  let running = true;
  let inView = true;
  let focused = document.hasFocus();
  let immediate = true;

  function place(props: SceneProps, initialPlacement: boolean) {
    const incoming = bodies.get(props.family)?.position;
    const direction = Math.sign(incoming ?? 1) || 1;
    const enter = (family: CelestialFamily | null, position: number) => {
      if (!family || bodies.has(family)) return;
      bodies.set(family, {
        // A model refresh can add a neighbor without changing the center.
        // Slide it in from the edge instead of over the selected body.
        position: initialPlacement
          ? position
          : props.family === target.family
            ? position * 2
            : position + direction,
        level: position === 0 ? clamp(props.effort) : 0.88,
        orbit: position === 0 && props.persistent ? 1 : 0,
        clock: 0,
      });
    };
    enter(props.family, 0);
    enter(props.previous, -1);
    enter(props.next, 1);
    target = props;
  }

  function schedule() {
    if (running && frame === undefined && inView && !document.hidden) {
      frame = requestAnimationFrame(tick);
    }
  }

  function tick(now: number) {
    frame = undefined;
    if (!running || !inView || document.hidden) return;
    const animate = focused && !target.reducedMotion;
    const elapsed = lastTick === undefined ? 0 : Math.min(0.06, (now - lastTick) / 1000);
    // Render motion at display cadence during interaction. Once settled, only
    // the slow rotations remain and 30 fps suffices, even on ProMotion displays.
    if (!immediate && elapsed < 0.031) {
      schedule();
      return;
    }
    immediate = false;
    lastTick = now;
    const move = animate ? 1 - Math.exp(-elapsed * 12) : 1;
    const light = animate ? 1 - Math.exp(-elapsed * 21) : 1;
    ctx.clearRect(0, 0, ART_SIZE, ART_SIZE);
    if (stars) ctx.drawImage(stars, 0, 0);
    for (const [family, body] of bodies) {
      const center = family === target.family;
      const leaving = !center && family !== target.previous && family !== target.next;
      const goal = center
        ? 0
        : family === target.previous
          ? -1
          : family === target.next
            ? 1
            : body.position < 0
              ? -2
              : 2;
      body.position = approach(body.position, goal, move);
      if (leaving && Math.abs(body.position) > 1.39) {
        bodies.delete(family);
        continue;
      }
      // Small bodies need a bright face to read on the far arm of the
      // orbit. Restore their usual phase when leaving Persistent.
      const effort = center ? (target.persistent ? 1 : clamp(target.effort)) : 0.88;
      body.level = approach(body.level, effort, light);
      const persistent = center && target.persistent ? 1 : 0;
      body.orbit = animate
        ? body.orbit +
          Math.sign(persistent - body.orbit) *
            Math.min(Math.abs(persistent - body.orbit), elapsed / 0.54)
        : persistent;
      const focus = clamp(1 - Math.abs(body.position));
      if (animate) body.clock += elapsed * focus;
      if (goal !== body.position || effort !== body.level || persistent !== body.orbit) {
        immediate = true;
      }
      if (Math.abs(body.position) > 1.39) continue;
      const image = art(family, body.level, body.clock);
      if (!image) continue;
      ctx.save();
      ctx.translate(ART_SIZE * (0.5 + 0.49 * body.position), ART_SIZE * 0.524);
      const width = ART_SIZE * (0.28 + 0.71 * focus);
      drawBody(ctx, image, width, body.orbit, body.clock);
      ctx.restore();
    }
    if (animate) schedule();
  }

  function refresh() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    immediate = true;
    lastTick = undefined;
    focused = document.hasFocus();
    schedule();
  }

  // CSS-hidden tabs and minimized windows retain DOM nodes. Cancel the exact
  // outstanding frame and resume from the same rotation instead of catching up.
  const observer = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (running && entry && entry.isIntersecting !== inView) {
      inView = entry.isIntersecting;
      refresh();
    }
  });
  observer.observe(canvas);
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("focus", refresh);
  window.addEventListener("blur", refresh);
  place(initial, true);
  schedule();
  return {
    update(props: SceneProps) {
      place(props, false);
      immediate = true;
      schedule();
    },
    dispose() {
      running = false;
      observer.disconnect();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("blur", refresh);
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
}

export function CelestialScene(props: SceneProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const initial = useRef(props);
  const scene = useRef<ReturnType<typeof mountScene>>(undefined);
  useLayoutEffect(() => {
    if (!canvas.current) return;
    const owner = mountScene(canvas.current, initial.current);
    scene.current = owner;
    return () => {
      owner?.dispose();
      scene.current = undefined;
    };
  }, []);
  const { family, previous, next, effort, persistent, reducedMotion } = props;
  useLayoutEffect(() => {
    scene.current?.update({ family, previous, next, effort, persistent, reducedMotion });
  }, [family, previous, next, effort, persistent, reducedMotion]);
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      width={ART_SIZE}
      height={ART_SIZE}
      className="pointer-events-none absolute inset-0 size-full"
    />
  );
}
