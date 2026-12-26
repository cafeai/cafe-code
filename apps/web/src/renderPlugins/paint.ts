import type { Paint, VectorPath } from "@cafecode/shared/renderPlugins";
// Only local faces. Preserve the app's emoji fallback and separate code stack.
export const fonts = {
  sans: 'ui-sans-serif, system-ui, "Cafe Emoji", sans-serif',
  mono: 'ui-monospace, "SFMono-Regular", Consolas, monospace',
  serif: "ui-serif, Georgia, serif",
  rounded:
    'ui-rounded, "Avenir Next", "Nunito", "DM Sans Variable", system-ui, "Cafe Emoji", sans-serif',
  system: 'system-ui, "Cafe Emoji", sans-serif',
};

export function paint(value: Paint) {
  if (typeof value === "string") return value;
  const stops = value.colors.join(",");
  return value.kind === "linear"
    ? `linear-gradient(${value.angle}deg,${stops})`
    : `radial-gradient(ellipse at ${value.x}% ${value.y}%,${stops})`;
}

export function vectorImage(body: string, w: number, h: number, pixel: boolean, stretch = false) {
  const edges = pixel
    ? 'shape-rendering="crispEdges"'
    : 'stroke-linecap="round" stroke-linejoin="round"';
  const fit = stretch ? 'preserveAspectRatio="none" ' : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" ${fit}${edges}>${body}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
export function drawPath([fill, d, stroke, width]: VectorPath) {
  const line = stroke === undefined ? "" : ` stroke="${stroke}" stroke-width="${width}"`;
  return `<path fill="${fill}" d="${d}"${line}/>`;
}
