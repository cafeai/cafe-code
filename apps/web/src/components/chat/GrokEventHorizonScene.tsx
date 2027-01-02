import { createHorizonArt } from "./GrokEventHorizonArt";
import { IllustrationCanvas, transition, type IllustrationFrame } from "./IllustrationCanvas";

interface HorizonTarget {
  effort: number;
  spectrum: number;
}

// Only the artwork depends on this value. Give the beta a steep blue disk
// and other native IDs a consistent orientation across catalog reordering.
function spectrumFor(model: string): number {
  if (model === "grok-5-beta") return 1;
  if (model === "grok-build") return 0;
  let hue = 0;
  for (const character of model) hue = (hue * 31 + character.charCodeAt(0)) % 97;
  return 0.1 + 0.7 * (hue / 97);
}

function createPainter(context: CanvasRenderingContext2D, initial: HorizonTarget) {
  const render = createHorizonArt(context);
  const power = transition(initial.effort);
  const tilt = transition(initial.spectrum);
  let time = 0;
  return (target: HorizonTarget, { elapsed, step, decay, tint }: IllustrationFrame) => {
    const effort = power(target.effort, step, decay);
    const spectrum = tilt(target.spectrum, step, decay);
    time += elapsed * (0.35 + effort * 1.1);
    render(effort, spectrum, time, tint);
    return effort !== target.effort || spectrum !== target.spectrum;
  };
}

export function GrokEventHorizonScene({
  model,
  effort,
  still = false,
}: {
  readonly model: string;
  readonly effort: number;
  readonly still?: boolean;
}) {
  return (
    <IllustrationCanvas
      create={createPainter}
      still={still}
      target={{
        effort: Number.isFinite(effort) ? Math.min(1, Math.max(0, effort)) : 0.5,
        spectrum: spectrumFor(model),
      }}
    />
  );
}
