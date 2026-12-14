import { STATUS_BEAT_HZ } from "../lib/statusAnimationBeat";
import type { RenderFrame, RenderLayer } from "@cafecode/shared/renderPlugins";

import { paint } from "./paint";

function outline(shape: RenderLayer["shape"]) {
  switch (shape) {
    case undefined:
    case "pill":
      return "border-radius:9999px";
    case "rect":
      return "border-radius:0";
    case "ellipse":
      return "border-radius:50%";
    default:
      return `clip-path:polygon(${shape.map(([x, y]) => `${x}% ${y}%`).join(",")})`;
  }
}

function pose(frame: RenderFrame) {
  return `opacity:${frame.opacity ?? 1};transform:translate(${frame.x ?? 0}%,${frame.y ?? 0}%) rotate(${frame.rotate ?? 0}deg) scale(${frame.scaleX ?? 1},${frame.scaleY ?? 1})`;
}

// The only file-derived tokens interpolated here are bounded numbers and
// validated hex colors. The host supplies every selector, function and unit.
export function compileProgressLayer(layer: RenderLayer, name: string) {
  const edge = layer.area === "edge";
  const width = edge
    ? `min(100%,calc(var(--cafe-slot-depth) * ${(layer.width ?? 100) / 100}))`
    : `${layer.width ?? 100}%`;
  const height = edge
    ? `calc(var(--cafe-slot-depth) * ${(layer.height ?? 100) / 100})`
    : `${layer.height ?? 100}%`;
  const top = edge
    ? `calc(100% - 1px + var(--cafe-slot-depth) * ${(layer.y ?? 0) / 100})`
    : `${layer.y ?? 0}%`;
  const motion = layer.animation;
  let rules = `.${name}{position:absolute;translate:-50%;left:${layer.x ?? 50}%;top:${top};width:${width};height:${height};transform-origin:${edge ? "top" : "center"};${outline(layer.shape)};background:${paint(layer.paint)};${motion ? pose(motion.frames[0]!) : ""}}`;
  if (layer.darkPaint) rules += `.dark .${name}{background:${paint(layer.darkPaint)}}`;

  if (motion) {
    const steps = (motion.seconds * STATUS_BEAT_HZ) / motion.frames.length;
    const delay = -Math.round((motion.offset ?? 0) * STATUS_BEAT_HZ) / STATUS_BEAT_HZ;
    const frames = motion.frames
      .map((frame, i) => `${(100 * i) / motion.frames.length}%{${pose(frame)}}`)
      .join("");
    rules += `@media (prefers-reduced-motion:no-preference){
      @keyframes ${name}{${frames}100%{${pose(motion.frames[0]!)}}}
      .${name}{animation:${name} ${motion.seconds}s steps(${steps},end) ${delay}s infinite var(--cafe-plugin-play-state,running)}
    }`;
  }
  if (layer.minWidth)
    rules += `@container cafe-progress-fill (width < ${layer.minWidth}rem){.${name}{display:none}}`;
  return rules;
}
