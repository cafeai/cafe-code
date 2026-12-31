import { geminiCelestialPalette, type GeminiCelestialFamily } from "./geminiCelestial.logic";

// All geometry and colors belong to the local illustration. Nothing supplied by
// an account is interpreted as markup, a URL, a paint value or a particle count.
type Paint = CanvasRenderingContext2D;
export type SunWeights = Record<GeminiCelestialFamily, number>;
const TAU = 2 * Math.PI;
const WHITE = "#fffcff";
const { sin, cos } = Math;
const lerp = (a: number, b: number, k: number) => a + k * (b - a);
const smooth = (v: number) => v * v * (3 - 2 * v);
const byte = (n: number) =>
  Math.round(Math.max(0, Math.min(255, n)))
    .toString(16)
    .padStart(2, "0");

// Store colors as #rrggbb so glows can fade out with the original hue. A blend
// can involve more than two models when a transition changes direction.
const spectra = Object.entries(geminiCelestialPalette).map(([name, pair]) => ({
  family: name as GeminiCelestialFamily,
  colors: pair.map((hex) => Number.parseInt(hex.slice(1), 16)),
}));

function blend(weights: SunWeights, side: 0 | 1) {
  let red = 0;
  let green = 0;
  let blue = 0;
  for (const { family, colors } of spectra) {
    const color = colors[side]!;
    const weight = weights[family];
    red += weight * (color >> 16);
    green += weight * ((color >> 8) & 255);
    blue += weight * (color & 255);
  }
  return "#" + byte(red) + byte(green) + byte(blue);
}

function mix(a: string, b: string, k: number) {
  const channel = (i: number) =>
    byte(lerp(Number.parseInt(a.slice(i, i + 2), 16), Number.parseInt(b.slice(i, i + 2), 16), k));
  return "#" + channel(1) + channel(3) + channel(5);
}

// Deterministic noise keeps the same granules and stars through every redraw.
function sequence(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function glow(
  ctx: Paint,
  x: number,
  y: number,
  width: number,
  height: number,
  color: string,
  opacity: number,
  falloff = 0.42,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(width, height);
  const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  halo.addColorStop(0, color);
  halo.addColorStop(falloff, color + "4a");
  halo.addColorStop(1, color + "00");
  ctx.globalAlpha = opacity;
  ctx.fillStyle = halo;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

function glint(ctx: Paint, x: number, y: number, size: number, color: string, opacity = 1) {
  ctx.save();
  ctx.translate(x, y);
  glow(ctx, 0, 0, size * 1.5, size * 1.5, color, opacity * 0.42);
  ctx.scale(size, size);
  ctx.beginPath();
  ctx.moveTo(0, -1);
  for (let i = 0; i < 4; i++) {
    ctx.quadraticCurveTo(0.047, -0.047, 1, 0);
    ctx.rotate(TAU / 4);
  }
  ctx.globalAlpha = opacity;
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

/** One small neutral plasma texture per open picker, shared by both rotating
 * stars. Sampling several frequencies of warped noise gives the surface detail
 * without uploading pixels, resampling noise or fetching textures each frame. */
function photosphere() {
  const canvas = document.createElement("canvas");
  const radius = 88;
  const size = radius * 2;
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const img = ctx.createImageData(size, size);
  const field = Float32Array.from({ length: 65536 }, sequence(17329));
  const sample = (x: number, y: number) => field[(x & 255) + ((y & 255) << 8)]!;
  function noise(x: number, y: number) {
    const i = Math.floor(x),
      j = Math.floor(y);
    const u = smooth(x - i),
      v = smooth(y - j);
    return lerp(
      lerp(sample(i, j), sample(i + 1, j), u),
      lerp(sample(i, j + 1), sample(i + 1, j + 1), u),
      v,
    );
  }
  for (let i = 0; i < size * size; i++) {
    const x = ((i % size) + 0.5) / radius - 1;
    const y = (Math.floor(i / size) + 0.5) / radius - 1;
    const d = x * x + y * y;
    if (d > 1) continue;
    // Project the noise onto the near hemisphere, compressing it at the limb.
    const z = Math.sqrt(1 - d),
      u = x / (1 + z),
      v = y / (1 + z);
    const a = u * 11 + 3 * noise(5 * u, 6 * v),
      b = v * 11 + 2 * noise(4 * v, 6 * u);
    const granule = noise(13 * a, 10 * b);
    const f =
      noise(a, b) * 0.36 +
      noise(2.9 * a, 2.9 * b) * 0.31 +
      noise(7 * a, 7 * b) * 0.23 +
      granule * 0.1;
    const vein = (1 - Math.abs(sin(12 * f + noise(4 * u, 4 * v) * 5))) ** 3;
    const intensity = (f - 0.44) * 1.8 + 0.2 + vein * 0.28 + granule * 0.13 + d ** 7 * 0.6;
    img.data[4 * i] = 255;
    img.data[4 * i + 1] = 251;
    img.data[4 * i + 2] = 247;
    img.data[4 * i + 3] = Math.min(1, intensity) * 229;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

// Build the fixed parts of the prominence curves once, then animate the
// heights of their control points independently from the rotating disk.
const flares = Array.from({ length: 74 }, (_, i) => {
  const start = i * 2.39996,
    end = start + 0.08 + 0.2 * (1 + cos(i * 2.1));
  return {
    x: cos(start),
    y: sin(start),
    cx: cos(start - 0.08),
    cy: sin(start - 0.08),
    ex: cos(end),
    ey: sin(end),
    height: 0.7 + 0.3 * sin(i * 0.76),
  };
});

function sun(
  ctx: Paint,
  texture: HTMLCanvasElement | null,
  x: number,
  r: number,
  color: string,
  t: number,
  energy: number,
  spin: number,
) {
  ctx.save();
  ctx.translate(x, 0);
  glow(ctx, 0, 0, 3.6 * r, 3.6 * r, color, 0.53 + energy * 0.25);
  glow(ctx, 0, 0, 1.64 * r, 1.64 * r, color, 0.98, 0.68);
  glow(ctx, 0, 0, 4 * r, 0.075 * r, color, 0.5);
  ctx.rotate(t * spin * 0.145);
  ctx.strokeStyle = color;
  ctx.lineWidth = 0.38 + energy * 0.38;
  for (const [i, p] of flares.entries()) {
    const d = r * (1.06 + (0.065 + 0.11 * energy) * (1 + sin(i * 3.7 + t * 0.7)) * p.height);
    ctx.beginPath();
    ctx.moveTo(r * p.x, r * p.y);
    ctx.bezierCurveTo(d * p.cx, d * p.cy, d * p.ex, d * p.ey, r * 0.91 * p.ex, r * 0.91 * p.ey);
    ctx.globalAlpha = 0.26 + 0.15 * cos(i + t);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  const rim = ctx.createRadialGradient(0, 0, 0, 0, 0, r);
  rim.addColorStop(0, color);
  rim.addColorStop(0.65, mix(color, "#1e0444", 0.51));
  rim.addColorStop(0.89, color);
  rim.addColorStop(0.991, mix(color, WHITE, 0.91));
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, TAU);
  ctx.fillStyle = rim;
  ctx.fill();
  ctx.globalCompositeOperation = "screen";
  if (texture) {
    ctx.globalAlpha = 0.83;
    ctx.drawImage(texture, -r, -r, r * 2, r * 2);
  }
  ctx.rotate(-t * 0.09 * spin);
  glow(ctx, -r * 0.35, -r * 0.37, r * 0.8, r * 0.74, WHITE, 0.36);
  ctx.restore();
}

const dust = Array.from({ length: 480 }, (_, i) => {
  const k = sin(i * 76.12) * cos(i * 2.27) * 2;
  return {
    k,
    trail: sin(i),
    offset: i * 2.39996,
    x: cos(i * 18) * k * 8,
    y: sin(i * 10) * k * 7,
    size: 0.56 + 1.06 * cos(i) ** 8,
  };
});

/** A twisted loop of filaments follows the two stars. Dust shares the same
 * geometry, using integrated travel so changing effort cannot skip a phase. */
function streams(
  ctx: Paint,
  radius: number,
  t: number,
  travel: number,
  energy: number,
  a: string,
  b: string,
) {
  const length = radius + 34 + energy * 20;
  // Reuse the coordinates rather than constructing thousands of tiny arrays.
  let x = 0,
    y = 0;
  function position(u: number, k: number, trail: number) {
    const edge = sin(2 * u),
      lobe = sin(u);
    const bend = (11 + 13 * energy) * cos(u + t * 0.35 + k * 0.15);
    x = length * lobe * (1 + 0.052 * k) + k * 6 * edge;
    y =
      edge * (27 + energy * 17 + k * (4 + 3 * energy) + bend) +
      lobe * (k * 4 + trail * 7) +
      sin(3 * u + t) * k * 2;
  }
  const flow = ctx.createLinearGradient(-length, 0, length, 0);
  flow.addColorStop(0, a + "8c");
  flow.addColorStop(0.36, a + "db");
  flow.addColorStop(0.5, mix(WHITE, b, 0.18));
  flow.addColorStop(0.64, b + "de");
  flow.addColorStop(1, b + "8c");
  ctx.strokeStyle = flow;
  for (let j = 0; j < 31; j++) {
    const k = (j - 15) / 10,
      trail = sin(t * 0.5 + j * 0.3);
    ctx.globalAlpha = (0.05 + energy * 0.05) * (1.5 - 0.65 * Math.abs(k));
    ctx.lineWidth = j === 15 ? 2.5 : 0.62;
    ctx.beginPath();
    for (let i = 0; i <= 96; i++) {
      position((TAU * i) / 96, k, trail);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 0.33 + energy * 0.33;
  for (const p of dust) {
    position(p.offset + t * (0.2 + 0.05 * p.k) + 0.16 * travel, p.k, p.trail);
    ctx.fillStyle = x > 0 ? b : a;
    ctx.fillRect(x + p.x, y + p.y, p.size, p.size);
  }
  ctx.globalAlpha = 1;
}

/** The wider orbit stays clear of the controls even as the pair revolves.
 * The same three paths morph between Neon ellipses, Carbon facets, Argon
 * waves, Hydrogen crossings, Helium double satellites and Flash trails. */
function orbits(
  ctx: Paint,
  t: number,
  travel: number,
  energy: number,
  a: string,
  b: string,
  weights: SunWeights,
) {
  const { carbon, argon, hydrogen, helium, flash } = weights;
  const corner = Math.PI / 3;
  for (let j = 0; j < 3; j++) {
    const tilt =
      0.09 * sin(t * 0.3 + 0.58) +
      (0.18 + 0.41 * hydrogen - 0.12 * helium) * (j - 1) -
      0.14 +
      carbon * 0.14;
    ctx.save();
    ctx.rotate(tilt);
    const rx = 115 + j * 15 + energy * 8 - hydrogen * 27;
    const ry = 52 + j * 7 + energy * 4 - hydrogen * 12 + helium * 12;
    let x = 0,
      y = 0;
    const position = (u: number) => {
      const facet = cos(corner / 2) / cos(((u + TAU) % corner) - corner / 2);
      const scale = 1 + carbon * (facet - 1) + argon * 0.082 * sin(6 * u - t * 0.64 + j * 0.76);
      x = rx * cos(u) * scale;
      y = ry * sin(u) * scale;
    };
    ctx.beginPath();
    for (let i = 0; i <= 108; i++) {
      position((TAU * i) / 108);
      ctx.lineTo(x, y);
    }
    ctx.lineWidth = 0.55 + 0.36 * carbon + 0.24 * argon;
    ctx.strokeStyle = j === 1 ? b : a;
    ctx.globalAlpha = 0.38 - j * 0.08 + 0.15 * hydrogen;
    ctx.stroke();
    for (let side = 0; side < 2; side++) {
      const phase = t * (0.26 + 0.09 * j) + 0.11 * travel + j * 2.3 + side * Math.PI;
      ctx.fillStyle = side ? a : b;
      for (let i = 32; i >= 0; i--) {
        position(phase - i * (0.023 + 0.033 * flash));
        ctx.globalAlpha = 0.48 * (1 - i / 33);
        ctx.fillRect(x, y, 1.3 + flash * 0.66, 1.3 + flash * 0.66);
      }
      glint(ctx, x, y, j === 0 ? 6 : 3, side ? a : b, 0.96);
      if (helium > 0.02) {
        position(phase + 0.13);
        glint(ctx, x, y, 4, side ? b : a, helium);
      }
    }
    ctx.restore();
  }
  if (flash > 0.01) {
    ctx.save();
    ctx.rotate(-0.39);
    for (let j = 0; j < 9; j++) {
      const x = ((t * 93 + j * 121) % 370) - 185,
        y = sin(j * 8.3) * 56;
      const gradient = ctx.createLinearGradient(x - 59, y, x, y);
      gradient.addColorStop(0, a + "00");
      gradient.addColorStop(1, b);
      ctx.globalAlpha = flash * 0.7;
      ctx.fillStyle = gradient;
      ctx.fillRect(x - 59, y, 59, 0.83);
      glint(ctx, x, y, 4, WHITE, flash);
    }
    ctx.restore();
  }
}

export function createTwinSuns(ctx: Paint) {
  const texture = photosphere();
  const random = sequence(4025);
  const stars = Array.from({ length: 310 }, () => ({
    u: random(),
    v: random(),
    light: random(),
    phase: random() * TAU,
  }));
  let time = 0,
    travel = 0;
  return (dt: number, energy: number, weights: SunWeights, tint: string) => {
    // Integrate the extra speed separately, so even a change after hours of
    // continuous rendering alters velocity without jumping to a new position.
    time += dt;
    travel += energy * dt;
    const { width, height } = ctx.canvas;
    const a = blend(weights, 0),
      b = blend(weights, 1);
    const scale = Math.min(width / 355, height / 210);
    if (!scale) return;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(width / 2, height / 2);
    ctx.scale(scale, scale);
    ctx.globalCompositeOperation = "lighter";
    glow(ctx, -122, -18, 228, 116, a, 0.147);
    glow(ctx, 122, 0, 228, 116, b, 0.145);
    // Theme-colored points are interleaved with each sun's own spectrum.
    for (const [i, p] of stars.entries()) {
      const alpha = (0.7 + 0.3 * cos(time * 1.26 + p.phase)) * sin(p.v * Math.PI);
      const x = ((p.u - 0.5) * width) / scale + sin(time * 0.13 + p.phase) * 1.5;
      const y = ((p.v - 0.5) * height) / scale + sin(time * 0.22 + p.phase) * 2;
      if (i % 37 === 0) glint(ctx, x, y, 2.1 + p.light * 3.4, i % 2 ? a : b, alpha);
      else {
        ctx.fillStyle = i % 3 === 0 ? tint : i % 2 ? a : b;
        ctx.globalAlpha = alpha * (0.34 + p.light * 0.51);
        const size = 0.52 + 1.12 * p.light * p.light;
        ctx.fillRect(x, y, size, size);
      }
    }
    ctx.globalAlpha = 1;
    orbits(ctx, time, travel, energy, a, b, weights);
    const phase = time * 0.15 + 0.29;
    const x = 65 * cos(phase),
      y = 49 * sin(phase);
    const radius = Math.hypot(x, y);
    ctx.save();
    ctx.rotate(Math.atan2(y, x) - 0.52);
    streams(ctx, radius, time, travel, energy, a, b);
    sun(ctx, texture, -radius, 23 + 11 * energy, a, time, energy, 1);
    sun(ctx, texture, radius, 16 + 8.5 * energy, b, time, energy, -1);
    ctx.restore();
    glow(ctx, 0, 0, 44, 19, mix(a, b, 0.5), 0.34 + energy * 0.46);
    glint(ctx, 0, 0, 6 + energy * 13 + sin(time) * 1.1, WHITE);
    if (energy > 0.76) {
      ctx.rotate(time * 0.22);
      glint(ctx, 0, 0, 31, mix(a, b, 0.64), (energy - 0.76) * 2.9);
    }
    ctx.restore();
  };
}
