// All artwork, color stops and counts are local to the renderer. The model
// catalog supplies a family, never a paint value, a resource URL or a path.
type Paint = CanvasRenderingContext2D;
type Random = () => number;
export const paperSunFamilies = ["haiku", "sonnet", "opus", "fable"] as const;
export type PaperSunFamily = (typeof paperSunFamilies)[number];
export type LandscapeWeights = Record<PaperSunFamily, number>;

// The design is a 408 x 256 print. Every animation channel uses these same
// units, independent of display scale or whether this is the settings preview.
const { PI, abs, sin, cos, min, max, pow, floor } = Math;
const circle = 2 * PI;
const W = 408;
const H = 256;
const sea = 190;
const clamp = (x: number) => max(0, min(1, x));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => t * t * (3 - 2 * t);

// Seed the engraving once. A scrub through dusk must not cause individual
// flecks of paper, stars or silhouettes to hop to new positions.
function dice(seed: number): Random {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function blend(a: string, b: string, t: number) {
  const x = Number.parseInt(a.slice(1), 16),
    y = Number.parseInt(b.slice(1), 16);
  const channel = (shift: number) =>
    Math.round(mix((x >> shift) & 255, (y >> shift) & 255, t))
      .toString(16)
      .padStart(2, "0");
  return "#" + channel(16) + channel(8) + channel(0);
}

// The paths below are closed local polygons with interleaved x,y coordinates.
function path(c: Paint, vs: readonly number[], ink: string) {
  c.beginPath();
  c.moveTo(vs[0]!, vs[1]!);
  for (let i = 2; i < vs.length; i += 2) c.lineTo(vs[i]!, vs[i + 1]!);
  c.closePath();
  c.fillStyle = ink;
  c.fill();
}
function line(c: Paint, x: number, y: number, a: number, b: number, ink: string, w = 1) {
  c.strokeStyle = ink;
  c.lineWidth = w;
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(a, b);
  c.stroke();
}
function disc(c: Paint, x: number, y: number, r: number, ink: string | CanvasGradient) {
  c.beginPath();
  c.arc(x, y, r, 0, circle);
  c.fillStyle = ink;
  c.fill();
}
function ring(c: Paint, x: number, y: number, r: number, ink: string, weight = 0.6) {
  c.strokeStyle = ink;
  c.lineWidth = weight;
  c.beginPath();
  c.arc(x, y, r, 0, circle);
  c.stroke();
}
function wash(c: Paint, y: number, h: number, colors: readonly string[]) {
  const g = c.createLinearGradient(0, y, 0, y + h);
  colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
  return g;
}
function aura(c: Paint, x: number, y: number, r: number, color: string) {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(1, color.slice(0, 7) + "00");
  disc(c, x, y, r, g);
}
function star(c: Paint, x: number, y: number, r: number, color: string) {
  c.fillStyle = color;
  c.beginPath();
  c.moveTo(x - r, y);
  c.quadraticCurveTo(x, y, x, y - r * 1.37);
  c.quadraticCurveTo(x, y, x + r, y);
  c.quadraticCurveTo(x, y, x, y + r * 1.37);
  c.quadraticCurveTo(x, y, x - r, y);
  c.fill();
}

// Keep the hand-cut, irregular spokes in a single retained path. The disc
// and its emblem can then turn independently of the paper's grain.
function markShape() {
  const radii = [0.91, 0.92, 1, 0.85, 0.97, 0.9, 0.93, 0.98, 0.82, 0.99, 0.94, 0.89];
  const offsets = [0, -0.04, 0.06, 0.015, 0.04, -0.015, 0.055, -0.01, 0.04, -0.035, 0.035, -0.045];
  const result = new Path2D();
  for (let i = 0; i < 12; i++) {
    const a = (i * PI) / 6 - 0.15 + offsets[i]!,
      h = radii[i]! * 50,
      w = 4.1 + sin(7 * i) * 0.7;
    for (const [u, v] of [
      [13, -3.8],
      [h - 2.2, -w],
      [h, -w * 0.38],
      [h - 0.5, w],
      [13, 4.1],
    ] as const) {
      result.lineTo(u * cos(a) - v * sin(a), u * sin(a) + v * cos(a));
    }
  }
  result.closePath();
  return result;
}

// Each open picker owns at most four transparent landscapes, one grain
// pattern and one optional crossfade layer. No document-sized intermediates.
function sheet() {
  const canvas = document.createElement("canvas");
  canvas.width = W * 2;
  canvas.height = H * 2;
  const c = canvas.getContext("2d");
  c?.scale(2, 2);
  return c;
}

function paperGrain() {
  const paper = sheet();
  if (!paper) return null;
  const grain = paper.createImageData(paper.canvas.width, paper.canvas.height),
    random = dice(42);
  for (let i = 0; i < grain.data.length; i += 4) {
    const v = 125 + (random() + random() - 1) * 124;
    grain.data[i] = v;
    grain.data[i + 1] = v;
    grain.data[i + 2] = v;
    grain.data[i + 3] = 255;
  }
  paper.putImageData(grain, 0, 0);
  return paper.canvas;
}

// Branch lengths taper and alternate sides in the silhouette. Draw the
// thousands of little cuts once on a plate, never on the animation path.
function pine(c: Paint, r: Random, x: number, y: number, h: number, ink: string) {
  c.save();
  c.translate(x, y);
  c.scale(h / 54, h / 54);
  path(c, [-1.2, 1, 0, -54, 1.3, 1], ink);
  for (let i = 0; i < 33; i++) {
    const a = i / 33,
      side = i % 2 ? 1 : -1,
      b = side * (0.1 + a * 11) * (0.55 + r() * 0.6),
      t = -54 + a * 41;
    path(
      c,
      [
        0,
        t,
        b * 0.56,
        t + 5,
        b,
        t + 5 + r() * 2,
        b * 0.59,
        t + 5,
        b * 0.78,
        t + 7,
        b * 0.35,
        t + 6,
        0,
        t + 8,
      ],
      ink,
    );
  }
  c.restore();
}
function observatory(c: Paint, x: number, y: number, scale: number, ink: string, light: string) {
  c.save();
  c.translate(x, y);
  c.scale(scale, scale);
  c.fillStyle = ink;
  c.fillRect(-22, -12, 48, 15);
  c.beginPath();
  c.arc(-3, -12, 16, PI, 2 * PI);
  c.fill();
  c.save();
  c.translate(-4, -12);
  c.rotate(-0.78);
  c.fillRect(11, -2.5, 18, 5);
  c.fillRect(27, -3.3, 2, 6.6);
  c.restore();
  line(c, -21, -12, 14, -12, light, 0.8);
  line(c, -3, -27, -3, -14, light, 0.6);
  c.fillStyle = light;
  for (let j = 0; j < 6; j++) c.fillRect(-15 + j * 6, -8, 2.2, 3);
  c.restore();
}
function spires(c: Paint, x: number, y: number, ink: string) {
  c.save();
  c.translate(x, y);
  for (const [u, v, w] of [
    [-24, 23, 10],
    [-15, 41, 10],
    [-7, 33, 12],
    [1, 54, 11],
    [10, 36, 9],
    [18, 22, 10],
    [26, 31, 6],
  ] as const) {
    c.fillStyle = ink;
    c.fillRect(u - w / 2, -v, w, v + 4);
    path(c, [u - w * 0.7, -v, u + 0.5, -v - w * 1.5, u + w * 0.66, -v], ink);
    line(c, u, -v - w * 1.5, u, -v - w * 1.5 - 5, ink, 0.72);
    if (v > 39)
      path(c, [u, -v - w * 1.5 - 5, u + 10, -v - w * 1.5 - 4, u, -v - w * 1.5 - 2], "#c35634");
    for (let j = 0; j < 3; j++) {
      c.fillStyle = "#ffda8d";
      c.fillRect(u - 2, -v + 3 + j * 7, 1.2, 2.8);
      if (j % 2) c.fillRect(u + 1, -v + 3 + j * 7, 1.2, 2.8);
    }
  }
  c.restore();
}
function boat(c: Paint, x: number, y: number, s: number, cloth: string, ink: string) {
  c.save();
  c.translate(x, y);
  c.scale(s, s);
  path(c, [-13, -4, 13, -4, 7, 0, -8, 0], ink);
  path(c, [0, -29, -11, -6, 0, -7], cloth);
  path(c, [2, -23, 11, -6, 2, -7], "#ec875b");
  line(c, 1, -30, 1, -3, ink, 0.7);
  path(c, [1, -30, 7, -29, 1, -27], "#af482d");
  line(c, -14, 1, 16, 1, cloth, 0.7);
  c.restore();
}
// Each palette progresses from the ridge nearest the horizon to the darkest
// foreground shadow. Only these four engraved plates can be requested.
const landscapeInks = {
  haiku: ["#d38e6c", "#996054", "#554243", "#282f32", "#151f23"],
  sonnet: ["#d99a59", "#b95d3e", "#626648", "#273b39", "#192b2a"],
  opus: ["#e29868", "#c2684b", "#784645", "#293640", "#18232a"],
  fable: ["#d79175", "#ac5849", "#764655", "#322f42", "#211e30"],
} as const;

function landscape(c: Paint, family: PaperSunFamily) {
  const r = dice(12361 + paperSunFamilies.indexOf(family) * 243);
  const ridge = family === "opus";
  const field = landscapeInks[family];
  const [, , , near, night] = field;

  // Mountains use sharp linear joins, the other families softer slopes.
  // All control lists run from x=0 to W. Sample one height per column.
  function crest(points: readonly number[], jag: number, seed: number) {
    const shape: number[] = [];
    for (let k = 2; k < points.length; k += 2) {
      const x0 = points[k - 2]!,
        x1 = points[k]!,
        y0 = points[k - 1]!,
        y1 = points[k + 1]!;
      for (let x = x0; x < x1; x++) {
        const t = (x - x0) / (x1 - x0);
        const wobble =
          sin(x * 0.34 + seed) * 0.76 +
          sin(x * 0.76 + seed) * 0.44 +
          sin(x * 0.159 + seed) * 2.1 +
          (r() - 0.5) * 1.6;
        shape.push(mix(y0, y1, ridge ? t : ease(t)) + wobble * jag);
      }
    }
    return shape;
  }
  function band(
    points: readonly number[],
    ink: string,
    shade: string,
    rough: number,
    trees = 0,
    end = H,
  ) {
    const ys = crest(points, rough, r() * 40).map((y) => min(y, end));
    c.beginPath();
    c.moveTo(0, end);
    ys.forEach((y, x) => c.lineTo(x, y));
    c.lineTo(W, ys[W - 1]!);
    c.lineTo(W, end);
    c.closePath();
    c.fillStyle = ink;
    c.fill();
    c.save();
    c.clip();
    for (let j = 0; j < 435; j++) {
      const x = floor(r() * W),
        y = ys[x]! + r() * 22,
        sz = r() * 12;
      line(c, x, y, x + sz * (x < W / 2 ? -1 : 1), y + sz * 0.93, shade, 0.43);
    }
    c.restore();
    if (trees) {
      for (let x = 0; x < W; x += 1 + floor(r() * 4)) {
        if (ys[x]! + 3 > end) continue;
        pine(c, r, x, ys[x]! + 2, (0.18 + r() * 0.93) * trees, ink);
      }
    }
  }
  // A common vanishing point lets the light path stay on the water during a change.
  band(
    [
      0, 106, 40, 132, 78, 101, 118, 142, 142, 133, 183, 160, 225, 153, 245, 142, 278, 148, 314,
      106, 362, 131, 408, 90,
    ],
    field[0],
    "#fff6d83d",
    1.35,
    0,
    sea,
  );
  if (ridge) {
    // Broken slopes, snow and etched shadow facets on the two nearest summits.
    for (const [px, py, rad, facing] of [
      [27, 98, 106, 1],
      [359, 88, 113, -1],
      [104, 115, 83, 1],
      [295, 132, 75, -1],
    ] as const) {
      c.save();
      c.translate(px, py);
      c.scale(facing, 1);
      const h = sea - py,
        trace = [-rad, h];
      for (let i = -60; i <= 60; i++) {
        const t = i / 60;
        trace.push(
          rad * t,
          h * (abs(t) * 0.91 + abs(t) * (0.076 * sin(t * 15) + 0.04 * sin(t * 27))) +
            (r() - 0.45) * 3,
        );
      }
      trace.push(rad, h);
      path(c, trace, field[1]);
      c.clip();
      path(c, [-rad, -5, 0, 0, -9, 17, 5, 22, 14, 39, -12, 41, -1, 50, -rad, h], field[2]);
      path(c, [0, 0, rad, 0.67 * h, rad, h, 23, 37, 54, 61, 12, 21], "#f7b174");
      for (let j = 0; j < 55; j++) {
        const q = r(),
          x = q * rad * 0.8,
          y = q * h * 0.83,
          side = j % 2 ? -1 : 1;
        path(
          c,
          [x, y, x + side * 8, y + 8, x + side * (16 + r() * 16), y + 21 + r() * 12],
          j % 3 ? "#ffe9be37" : "#58293850",
        );
      }
      path(
        c,
        [
          -rad,
          -4,
          rad,
          -4,
          rad,
          27,
          34,
          19,
          51,
          36,
          19,
          18,
          28,
          33,
          4,
          10,
          7,
          19,
          -4,
          10,
          -18,
          30,
          -14,
          17,
          -31,
          29,
          -24,
          15,
          -rad,
          51,
        ],
        "#ffdfa5",
      );
      path(
        c,
        [0, 0, -10, 12, -7, 10, -14, 20, -14, 14, -26, 26, -19, 13, -36, 25, -rad, 42, -rad, -8],
        "#dfa38a",
      );
      for (let j = -100; j < rad; j += 2.1) {
        const y = abs(j) * 0.83 + 5;
        line(c, j, y, j - 13, y + 21, "#492f3552", 0.42);
      }
      c.restore();
    }
  }
  if (family === "sonnet") {
    band(
      [0, 139, 50, 120, 94, 142, 145, 149, 210, 174, 300, 154, 371, 124, 408, 132],
      field[1],
      "#ffa97894",
      0.6,
      0,
      sea,
    );
    for (let j = 0; j < 26; j++) {
      const x = r() * 72 + 9,
        y = 141 + sin(x * 0.08) * 5;
      c.fillStyle = "#ffe1ad";
      c.fillRect(x, y, 11, 14);
      path(c, [x - 2, y, x + 4, y - 6, x + 12, y], field[2]);
    }
    c.fillStyle = field[2];
    c.fillRect(60, 99, 9, 40);
    path(c, [58, 100, 64, 85, 71, 100], field[2]);
  }
  band(
    [0, 139, 65, 147, 122, 161, 183, 178, 214, 183, 254, 173, 302, 160, 360, 135, 408, 127],
    family === "sonnet" ? "#8c754a" : field[2],
    "#fcc78849",
    0.68,
    0,
    sea,
  );
  // Small cuts through the second ridge reveal sunset behind the village.
  if (family === "sonnet") {
    for (let j = 0; j < 11; j++) {
      c.beginPath();
      c.moveTo(286, 170 + j * 4);
      c.quadraticCurveTo(317 + j * 5, 153, 416, 150 + j * 0.6);
      c.strokeStyle = "#f4cb7b92";
      c.lineWidth = 1.2;
      c.stroke();
    }
  }
  band(
    [
      0, 138, 59, 157, 86, 156, 136, 177, 185, 187, 227, 192, 271, 179, 312, 162, 345, 164, 382,
      147, 408, 139,
    ],
    near,
    "#f8c09032",
    0.55,
    family === "sonnet" ? 0 : 8,
    sea,
  );
  if (family === "opus") observatory(c, 75, 158, 0.96, night, "#ffcc80");
  if (family === "fable") spires(c, 324, 165, night);
  if (family === "sonnet") {
    // The bridge is drawn as actual arches with an open space beneath each.
    c.beginPath();
    c.moveTo(59, 165);
    c.lineTo(312, 165);
    c.lineTo(312, 190);
    for (let j = 0; j < 6; j++) {
      const a = 312 - j * 42;
      c.lineTo(a - 3, 190);
      c.bezierCurveTo(a - 3, 163, a - 40, 163, a - 40, 190);
    }
    c.lineTo(59, 190);
    c.closePath();
    c.fillStyle = near;
    c.fill();
    line(c, 59, 163, 312, 163, near, 2);
    for (let j = 0; j < 14; j++) {
      const x = j < 8 ? j * 14 : 280 + j * 8,
        y = x < 200 ? 157 + x * 0.17 : 168 - (x - 320) * 0.29,
        h = 17 + r() * 32;
      c.beginPath();
      c.ellipse(x, y - h * 0.48, 2 + r() * 2.2, h * 0.55, 0, 0, circle);
      c.fillStyle = near;
      c.fill();
    }
  }
  if (family === "haiku") {
    c.save();
    c.translate(86, 161);
    for (let j = 0; j < 4; j++) {
      c.fillStyle = night;
      c.fillRect(-9 + j, -9 - j * 10, 18 - j * 2, 11);
      const w = 23 - j * 3,
        y = -9 - j * 10;
      path(
        c,
        [
          -w,
          y - 2,
          -w * 0.59,
          y - 1,
          0,
          y - 10,
          w * 0.56,
          y - 1,
          w,
          y - 2,
          w * 0.66,
          y + 2,
          -w * 0.66,
          y + 2,
        ],
        night,
      );
      c.fillStyle = "#ffd68f";
      for (let k = -1; k <= 1; k++) c.fillRect(k * 4 - 1, y + 3, 2, 2.5);
    }
    line(c, 0, -59, 0, -42, night, 1);
    disc(c, 0, -54, 1.4, night);
    c.restore();
  }
  // Each foreground is an ink-cut vignette with an open channel of water.
  band(
    [
      0, 159, 30, 183, 64, 184, 106, 204, 127, 215, 156, 232, 177, 256, 220, 265, 253, 249, 285,
      220, 332, 203, 363, 188, 386, 158, 408, 140,
    ],
    near,
    "#efad663a",
    1,
    0,
  );
  band(
    [0, 184, 69, 216, 108, 223, 157, 252, 206, 272, 245, 255, 309, 225, 335, 221, 408, 166],
    night,
    "#ffc7852a",
    1.1,
    0,
  );
  if (family !== "sonnet") {
    for (let j = 0; j < 70; j++) {
      const x = r() * 146,
        side = j % 2 === 0,
        m = side ? x : W - x,
        y = side ? 182 + x * 0.48 : 156 + x * 0.74;
      pine(c, r, m, y + 18, (0.22 + 0.92 * r()) * (1 - x / 160) * (side ? 59 : 88), night);
    }
    pine(c, r, 372, 214, family === "haiku" ? 117 : 95, night);
    pine(c, r, 393, 224, 148, night);
    pine(c, r, 32, 226, family === "fable" ? 131 : 92, night);
    pine(c, r, 51, 218, 69, night);
  }
  // Fine ochre grasses and seed heads catch the last glints of light.
  for (let j = 0; j < 170; j++) {
    const x = (r() < 0.5 ? r() * 0.38 : 0.62 + r() * 0.38) * W,
      y = 262 - r() * 12,
      h = 4 + (r() * 30 * abs(x - W / 2)) / (W / 2),
      dx = (r() - 0.46) * 18;
    c.strokeStyle = j % 4 ? "#c6885366" : "#f3b86baa";
    c.lineWidth = 0.68;
    c.beginPath();
    c.moveTo(x, y);
    c.quadraticCurveTo(x + dx * 0.2, y - h * 0.72, x + dx, y - h);
    c.stroke();
    if (j % 5 === 0) disc(c, x + dx, y - h, r() * 1.25, "#ffc187");
  }
}

// First use creates just one plate. Cross-fading is done in a separate
// transparent layer with additive, premultiplied weights so the sky does not
// shine through opaque trees as we scrub or reverse a model change.
function terrainPainter(c: Paint) {
  const cache = new Map<PaperSunFamily, HTMLCanvasElement | null>();
  let layer: Paint | null | undefined;
  function plate(family: PaperSunFamily) {
    if (!cache.has(family)) {
      const panel = sheet();
      if (panel) landscape(panel, family);
      cache.set(family, panel?.canvas ?? null);
    }
    return cache.get(family);
  }
  return (weights: LandscapeWeights) => {
    const dominant = paperSunFamilies.reduce((best, key) =>
      weights[key] > weights[best] ? key : best,
    );
    if (weights[dominant] < 0.999 && layer === undefined) layer = sheet();
    if (weights[dominant] >= 0.999 || !layer) {
      const backdrop = plate(dominant);
      if (backdrop) c.drawImage(backdrop, 0, 0, W, H);
      return;
    }
    layer.clearRect(0, 0, W, H);
    layer.globalCompositeOperation = "lighter";
    for (const family of paperSunFamilies) {
      const strength = weights[family];
      if (strength < 0.001) continue;
      const backdrop = plate(family);
      if (!backdrop) continue;
      layer.globalAlpha = strength;
      const inset = (1 - strength) * 12;
      layer.drawImage(backdrop, -inset, 0, W + 2 * inset, H);
    }
    c.drawImage(layer.canvas, 0, 0, W, H);
  };
}

function cloud(c: Paint, x: number, y: number, w: number) {
  c.save();
  c.translate(x, y);
  c.scale(w / 110, w / 110);
  c.globalAlpha = 0.76;
  c.fillStyle = "#ffedc9";
  c.beginPath();
  c.moveTo(0, 0);
  c.bezierCurveTo(9, -1, 19, -5, 32, -4);
  c.bezierCurveTo(51, -7, 49, -12, 65, -10);
  c.bezierCurveTo(74, -8, 77, -4, 89, -4);
  c.lineTo(110, 0);
  c.closePath();
  c.fill();
  line(c, -12, 3, 77, 3, "#ffe5b9", 1.05);
  line(c, 54, 6, 128, 6, "#ffe0b6", 0.75);
  c.restore();
}

export function createPaperSun(c: Paint) {
  const foreground = terrainPainter(c);
  const paper = paperGrain();
  const burst = markShape();
  const astro = dice(96);
  const stars = Array.from(
    { length: 235 },
    () => [astro() * W, astro() * 166, astro(), astro() * circle] as const,
  );
  const streaks = Array.from(
    { length: 465 },
    () => [astro(), astro(), astro(), astro() * circle] as const,
  );
  const flares = Array.from(
    { length: 110 },
    (_, i) => [(i * circle) / 110, astro(), astro()] as const,
  );
  // Reuse the sun's parallel cuts across frames instead of submitting a
  // separate stroke for every fleck on every redraw.
  const cuts = new Path2D();
  for (const [x, y, width] of streaks) {
    cuts.moveTo(x * 100, y * 100);
    cuts.lineTo(x * 100 + width * 23, y * 100);
  }
  return (u: number, weights: LandscapeWeights, t: number, tint: string) => {
    // Cover the element, preserving a circular sun even if a custom theme
    // changes the aspect ratio or the settings sample has a smaller crop.
    const width = c.canvas.width,
      height = c.canvas.height;
    const scale = max(width / W, height / H);
    c.setTransform(scale, 0, 0, scale, (width - W * scale) / 2, (height - H * scale) / 2);

    const mid = clamp(u * 2),
      night = clamp(u * 2 - 1),
      cx = 204,
      cy = 113 - u * 31 + 1.5 * sin(t * 0.49),
      r = 36 + u * 28;
    const tones = (a: string, b: string, d: string) => blend(blend(a, b, mid), d, night);
    const sky = tones("#9fc9c8", "#344861", "#0c122b"),
      edge = tones("#fef5cf", "#f7bc8e", "#994059");
    const seaInk = tones("#4c8484", "#475562", "#202338");
    c.fillStyle = wash(c, 0, sea, [sky, tones("#f8e8cd", "#e99d79", "#23284d"), edge, "#ffd892"]);
    c.fillRect(0, 0, W, H);
    c.save();
    c.globalAlpha = 1 - 0.75 * night;
    aura(c, cx, cy + 46, r * 3, "#ffbb668d");
    c.restore();
    c.fillStyle = wash(c, sea, H - sea, [edge, seaInk, tones("#356d72", "#283945", "#171e2b")]);
    c.fillRect(0, sea, W, H - sea);
    // A star chart in fine copper ink behind the central risograph disc.
    c.save();
    for (const [x, y, k, p] of stars) {
      c.globalAlpha = (0.14 + u * 0.86) * (1 - y / 191) * (0.67 + 0.32 * sin(t * 1.4 + p));
      disc(c, x, y, 0.26 + 0.91 * k * k, "#fff4d1");
    }
    c.globalAlpha = 0.56;
    ring(c, cx, cy, r + 8, "#ffecd4", 0.65);
    // Let the user's accent reach the orbital ink without altering the
    // Claude emblem or the contrast of any controls in front of the print.
    c.globalAlpha = 0.4;
    ring(c, cx, cy, r + 26, tint, 0.65);
    c.globalAlpha = 0.56;
    c.setLineDash([1, 4]);
    ring(c, cx, cy, r + 41, "#fff0d7bf", 0.8);
    c.setLineDash([]);
    for (const [a, h, b] of flares) {
      const ang = a + t * 0.012,
        d = r + 11 + b * 5,
        len = 6 + pow(h, 3) * 55 + u * 6;
      c.globalAlpha = (0.22 + u * 0.38) * (0.6 + b * 0.4);
      line(
        c,
        cx + cos(ang) * d,
        cy + sin(ang) * d,
        cx + cos(ang) * (d + len),
        cy + sin(ang) * (d + len),
        "#ffe9b7",
        h > 0.92 ? 0.94 : 0.52,
      );
    }
    c.restore();
    for (const [x, y, w] of [
      [83, 67, 3.6],
      [117, 39, 2.3],
      [291, 45, 3.4],
      [334, 27, 1.9],
      [247, 17, 2],
      [359, 64, 2.5],
    ] as const) {
      const f = 0.78 + 0.2 * sin(t * 1.2 + x);
      star(c, x, y, w * f, "#fff7d5");
      aura(c, x, y, 12, "#ffe1a440");
    }
    // A drifting moon tracks the outer arc. Faster motion is local to Fast mode.
    const longitude = t * 0.052 - 1.06 + u * 0.65;
    disc(c, cx + cos(longitude) * (r + 26), cy + sin(longitude) * (r + 26), 3.25, "#ffefd1");
    aura(c, cx, cy, r * 1.85, "#ffbc56cd");
    disc(c, cx, cy, r + 1, "#ffdfae");
    disc(c, cx, cy, r, wash(c, cy - r, 2 * r, ["#e26e49", "#dd5e39", "#fa9a51"]));
    c.save();
    c.beginPath();
    c.arc(cx, cy, r, 0, circle);
    c.clip();
    c.save();
    c.translate(cx - r, cy - r);
    c.scale(r / 50, r / 50);
    c.strokeStyle = "#ffdd9c2c";
    c.lineWidth = 0.54;
    c.stroke(cuts);
    c.restore();
    for (let j = 0; j < 13; j++)
      line(
        c,
        cx - r,
        cy + r * 0.52 + 3 * j,
        cx + r,
        cy + r * 0.52 + 3 * j,
        "#ffdc9779",
        0.62 + j * 0.09,
      );
    c.restore();
    const logoScale = (r * (0.58 + 0.085 * u)) / 50;
    c.save();
    c.translate(cx, cy - 0.5);
    c.rotate(t * 0.055 + 0.82 * u);
    c.scale(logoScale, logoScale);
    c.fillStyle = "#fff0cf";
    c.fill(burst);
    c.restore();
    // Broken, parallel strokes on the lake suggest the same hand as the mountain shading.
    for (const [x, y, k, p] of streaks) {
      const yy = sea + y * (H - sea),
        xx = cx + (x - 0.5) * (236 - y * 130) + sin(t * 1.6 + p) * 3;
      const d = abs(xx - cx - 8 * sin(y * 9)),
        hot = d < (17 + 27 * y) * k;
      line(
        c,
        xx,
        yy,
        xx + 2 + (hot ? 21 : 12) * k,
        yy,
        hot ? "#ffe9aef0" : k > 0.8 ? "#1e263b70" : "#ffc58678",
        0.34 + 0.99 * k,
      );
    }
    // Long banks of pale cloud pass through the lower edge of the sun.
    cloud(c, 4 + sin(t * 0.09) * 12, 91, 104);
    cloud(c, 87 + sin(t * 0.1) * 14, 133, 95);
    cloud(c, 238 + cos(t * 0.09) * 14, 122, 85);
    cloud(c, 326 + sin(t * 0.075) * 10, 74, 102);
    for (let j = 0; j < 4; j++) {
      const x = 108 - 18 * night + cos(t * 0.19) * 7 + j * 10,
        y = 89 + sin(j * 2.3) * 6 + sin(t * 0.66 + j) * 2 - j * 3,
        f = 2.5 + sin(j * 1.7 + t * 1.7);
      c.strokeStyle = "#473735";
      c.lineWidth = 0.98;
      c.beginPath();
      c.moveTo(x - 4, y - f * 0.7);
      c.quadraticCurveTo(x - 1, y - f * 0.77, x, y);
      c.quadraticCurveTo(x + 2, y - f, x + 4, y - f);
      c.stroke();
    }
    foreground(weights);
    boat(
      c,
      173 + sin(t * 0.15) * 6,
      222 + sin(t * 0.91) * 0.56,
      0.62 + 0.21 * weights.haiku,
      "#ffefc9",
      "#161e27",
    );
    c.save();
    c.globalAlpha = 0.18 + 0.27 * night;
    c.fillStyle = wash(c, 124, 98, ["#10112700", "#151930"]);
    c.globalCompositeOperation = "multiply";
    c.fillRect(0, 124, W, H - 124);
    c.restore();
    for (let j = 0; j < 24; j++) {
      const [x, y, k, p] = stars[j]!;
      disc(
        c,
        x + cos(t * 0.7 + p) * 5,
        H - ((y + t * (1 + k)) % 57),
        0.46 + 0.66 * k,
        j % 4 === 0 ? tint : "#ffcf7dad",
      );
    }
    if (paper) {
      c.save();
      c.globalCompositeOperation = "overlay";
      c.globalAlpha = 0.275;
      c.drawImage(paper, 0, 0, W, H);
      c.restore();
    }
  };
}
