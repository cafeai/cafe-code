import { IllustrationCanvas, transition, type IllustrationFrame } from "./IllustrationCanvas";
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
};

function targetFor(family: SceneProps["family"], effort: number, fast: boolean): Target {
  return {
    // The artwork fallback has no effect on model identity or provider behavior.
    family: family === "other" ? "opus" : family,
    effort: Number.isFinite(effort) ? Math.max(0, Math.min(1, effort)) : 0.5,
    fast,
  };
}

function createPainter(context: CanvasRenderingContext2D, initial: Target) {
  const power = transition(initial.effort);
  const speed = transition(Number(initial.fast));
  const weights: LandscapeWeights = { haiku: 0, sonnet: 0, opus: 0, fable: 0 };
  const fades = paperSunFamilies.map((family) => ({
    family,
    advance: transition(Number(family === initial.family)),
  }));
  let phase = 0;
  const render = createPaperSun(context);
  return (target: Target, { elapsed, step, decay, tint }: IllustrationFrame) => {
    const effort = power(target.effort, step, decay);
    const fast = speed(Number(target.fast), step, decay);
    let changing = effort !== target.effort || fast !== Number(target.fast);
    for (const { family, advance } of fades) {
      const goal = Number(family === target.family);
      weights[family] = advance(goal, step, decay);
      if (weights[family] !== goal) changing = true;
    }
    // Advance the clock rather than multiplying absolute time by Fast mode.
    // A toggle can never jump the moon, clouds or emblem to another position.
    phase += elapsed * (1 + 1.3 * fast);
    render(effort, weights, phase, tint);
    return changing;
  };
}

export function ClaudePaperSunScene({ family, effort, fast, still = false }: SceneProps) {
  return (
    <IllustrationCanvas
      create={createPainter}
      target={targetFor(family, effort, fast)}
      still={still}
    />
  );
}
