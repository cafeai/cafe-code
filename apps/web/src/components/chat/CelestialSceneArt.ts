import type { CelestialFamily } from "./celestialPicker.logic";

/**
 * Self-contained illustrations. Only the physical objects have intrinsic colors.
 * The sky inherits the popover. No remote textures or model-supplied URLs.
 */
type Paint = CanvasRenderingContext2D;
const TAU = Math.PI * 2;
const DISK = 336;
const WRAP = 1024; // Power of two so the rotating texture wraps at its seam.
export const ART_SIZE = 640;

/** Deterministic decorative seed keeps surface detail stable across frames. */
function sequence(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function surface(width: number, height = width, readPixels = false) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext("2d", { willReadFrequently: readPixels });
}

function glow(g: Paint, x: number, y: number, radius: number, color: string) {
  const gradient = g.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, color);
  // Fade the same hue toward zero alpha. Interpolating to transparent
  // black instead would draw dark streaks through the star's bright core.
  gradient.addColorStop(1, color.slice(0, 7) + "00");
  g.fillStyle = gradient;
  g.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

export function starField(tint: string) {
  const g = surface(ART_SIZE);
  if (!g) return null;
  const random = sequence(942);
  for (let i = 0; i < 620; ++i) {
    const x = random() * ART_SIZE;
    const y = random() * ART_SIZE;
    const radius = 0.55 + random() ** 5 * 1.7;
    g.globalAlpha = (0.16 + random() * 0.66) * Math.sin((Math.PI * y) / ART_SIZE);
    if (radius > 2) glow(g, x, y, 5, "#8396e2");
    g.fillStyle = i % 3 ? "#e4eeff" : tint;
    g.fillRect(x, y, radius, radius);
  }
  return g.canvas;
}

/** Build in the disk's own plane. Rotation happens before its perspective tilt. */
function spiral() {
  const g = surface(ART_SIZE);
  if (!g) return null;
  const random = sequence(432);
  g.translate(ART_SIZE / 2, ART_SIZE / 2);
  glow(g, 0, 0, 300, "#28306a9c");
  g.globalCompositeOperation = "lighter";
  // Scatter stars along logarithmic arms with dust lanes and a diffuse rim.
  for (let i = 0; i < 25000; ++i) {
    const r = 7 + random() ** 0.8 * 277;
    const angle =
      Math.log(1 + r / 44) * 4.5 +
      Math.PI * (i % 2) +
      (random() + random() + random() - 1.5) * 0.76;
    const spread = 12 + 51 * random() ** 3;
    const x = r * Math.cos(angle) + (random() - 0.5) * spread;
    const y = r * Math.sin(angle) + (random() - 0.5) * spread;
    const size = 0.6 + random() ** 5 * 1.65;
    g.globalAlpha = Math.min(1, (292 - r) / 117) * (0.19 + size * 0.26);
    g.fillStyle = i % 9 === 0 ? "#ffb793" : i % 4 === 0 ? "#d0aeff" : "#aacbff";
    g.fillRect(x, y, size, size * 1.5);
    if (i % 24 === 0) glow(g, x, y, 10, "#6583ce46");
  }
  g.globalAlpha = 1;
  glow(g, 0, 0, 148, "#9a86b9");
  glow(g, 0, 0, 96, "#ffb797");
  glow(g, 0, 0, 69, "#fff7d8");
  return g.canvas;
}

/** Tiled noise octaves supply lunar seas and granular solar plasma. */
function reliefMap(g: Paint, solar: boolean) {
  const random = sequence(solar ? 8 : 715);
  const field = new Float32Array(WRAP * DISK);
  // Stop at the native texel. Sub-pixel pitches would quadruple the
  // allocation on each pass without adding visible detail to this map.
  for (let pitch = 64; pitch >= 1; pitch /= 2) {
    const columns = WRAP / pitch;
    const grid = new Float32Array(columns * (Math.ceil(DISK / pitch) + 1));
    for (let i = 0; i < grid.length; ++i) grid[i] = random();
    const weight = solar ? 1 / (1 + pitch / 10) : pitch ** 0.25;
    for (let y = 0; y < DISK; ++y) {
      const row = Math.floor(y / pitch) * columns;
      const v = (y % pitch) / pitch;
      for (let x = 0; x < WRAP; ++x) {
        const col = Math.floor(x / pitch);
        const left = row + col;
        const right = row + ((col + 1) % columns);
        const u = (x % pitch) / pitch;
        // The extra row permits interpolation through the final latitude.
        const upper = grid[left]! * (1 - u) + grid[right]! * u;
        const lower = grid[left + columns]! * (1 - u) + grid[right + columns]! * u;
        const i = y * WRAP + x;
        field[i] = field[i]! + ((1 - v) * upper + v * lower - 0.5) * weight;
      }
    }
  }
  const image = g.createImageData(WRAP, DISK);
  for (let i = 0; i < field.length; ++i) {
    const h = field[i]!;
    const value = solar ? 186 + h * 76 : 174 + h * 34;
    image.data[4 * i] = solar ? 255 : value;
    image.data[4 * i + 1] = value;
    image.data[4 * i + 2] = solar ? 46 + h * 78 : value + 7;
    image.data[4 * i + 3] = 255;
  }
  g.putImageData(image, 0, 0);
  if (solar) return;
  for (let i = 0; i < 2100; ++i) {
    const x = random() * WRAP;
    const y = random() * DISK;
    const radius = 0.6 + random() ** 10 * 10;
    const stamp = (cx: number) => {
      glow(g, cx - radius * 0.19, y, radius * 1.15, "#ffffffb0");
      glow(g, cx, y, radius, "#12121ebe");
    };
    stamp(x);
    if (x < 14) stamp(x + WRAP);
    if (x > WRAP - 14) stamp(x - WRAP);
  }
}

// Stylized continent silhouettes and clusters of city lights, in cylindrical
// equal-area projection. Longitude wraps while latitude crowds toward the poles.
function nightMap(g: Paint) {
  const random = sequence(465);
  const px = (lon: number) => WRAP * (0.5 + lon / 360);
  const py = (lat: number) => (DISK * (1 - Math.sin((lat * Math.PI) / 180))) / 2;
  const land = (...points: [number, number][]) => {
    g.beginPath();
    for (const [lon, lat] of points) g.lineTo(px(lon), py(lat));
    g.closePath();
    g.fill();
  };
  g.fillStyle = "#172639";
  land(
    [-17, 15],
    [-10, 29],
    [0, 36],
    [11, 37],
    [12, 33],
    [32, 31],
    [44, 12],
    [51, 12],
    [42, -2],
    [39, -18],
    [32, -32],
    [18, -35],
    [11, -16],
    [13, -1],
    [9, 4],
    [-1, 6],
    [-11, 5],
  );
  land(
    [-10, 36],
    [-9, 44],
    [-1, 44],
    [-5, 49],
    [11, 55],
    [5, 60],
    [30, 71],
    [62, 68],
    [102, 76],
    [177, 69],
    [169, 56],
    [142, 55],
    [141, 43],
    [128, 42],
    [123, 30],
    [109, 21],
    [108, 12],
    [104, 8],
    [100, 2],
    [97, 17],
    [89, 22],
    [80, 9],
    [76, 8],
    [69, 22],
    [56, 26],
    [49, 29],
    [56, 22],
    [43, 13],
    [35, 30],
    [28, 37],
    [40, 42],
    [32, 46],
    [24, 40],
    [16, 44],
    [17, 38],
    [8, 44],
    [2, 41],
  );
  land([-8, 51], [-4, 59], [1, 52]);
  land([130, 32], [145, 45], [142, 36]);
  land(
    [113, -22],
    [115, -31],
    [128, -33],
    [137, -31],
    [149, -38],
    [154, -28],
    [145, -12],
    [137, -17],
    [129, -13],
  );
  land(
    [-169, 65],
    [-130, 72],
    [-86, 70],
    [-58, 53],
    [-66, 46],
    [-82, 30],
    [-81, 24],
    [-97, 28],
    [-83, 9],
    [-105, 19],
    [-125, 45],
    [-140, 59],
    [-162, 57],
  );
  land(
    [-80, 9],
    [-67, 12],
    [-50, 1],
    [-35, -5],
    [-45, -22],
    [-59, -38],
    [-69, -55],
    [-75, -33],
    [-80, -9],
  );
  land([-57, 63], [-72, 78], [-23, 82], [-33, 70]);
  g.globalCompositeOperation = "source-atop";
  const cities = [
    [-1, 52],
    [5, 49],
    [13, 52],
    [24, 47],
    [32, 41],
    [12, 44],
    [5, 40],
    [39, 53],
    [31, 30],
    [47, 24],
    [56, 27],
    [69, 30],
    [77, 27],
    [88, 24],
    [76, 15],
    [104, 15],
    [117, 36],
    [115, 29],
    [126, 37],
    [138, 37],
    [30, -27],
    [-72, 41],
    [-93, 38],
    [-116, 37],
    [-54, -25],
    [-98, 23],
    [146, -29],
  ] as const;
  for (const [lon, lat] of cities) {
    const x = px(lon),
      y = py(lat);
    glow(g, x, y, 14, "#ffaf4538");
    for (let i = 0; i < 120; ++i) {
      const angle = random() * TAU;
      const r = random() ** 1.6 * 22;
      g.globalAlpha = 0.24 + random() * 0.76;
      g.fillStyle = i % 4 ? "#ffbc60" : "#fffae1";
      g.fillRect(x + r * Math.cos(angle), y + r * Math.sin(angle), 1.5, 1.5);
    }
  }
  g.globalCompositeOperation = "destination-over";
  g.globalAlpha = 1;
  g.fillStyle = "#061123";
  g.fillRect(0, 0, WRAP, DISK);
}

function solarRays() {
  const g = surface(ART_SIZE);
  if (!g) return null;
  const random = sequence(970);
  g.translate(ART_SIZE / 2, ART_SIZE / 2);
  glow(g, 0, 0, 288, "#ff8522b5");
  for (let i = 0; i < 950; ++i) {
    g.rotate(random() * TAU);
    const length = 200 + random() ** 3 * 116;
    g.fillStyle = "#ffb25611";
    g.beginPath();
    g.moveTo(-random() * 8, -158);
    g.lineTo(0, -length);
    g.lineTo(random() * 8, -158);
    g.fill();
    if (i % 67 === 0) {
      // Magnetic loops arch just above the photosphere.
      g.strokeStyle = "#ff611fb0";
      g.lineWidth = 1 + random() * 2;
      g.beginPath();
      const peak = 180 + 43 * random();
      g.moveTo(-7, -157);
      g.bezierCurveTo(-39 * random(), -peak, 30 * random(), -peak, 14, -160);
      g.stroke();
    }
  }
  return g.canvas;
}

/**
 * Inverse-project the visible hemisphere once for all three maps. Each entry
 * stores one visible pixel, its longitude, its latitude row and its surface
 * normal. Tilting the axis brings the northern hemisphere into view. No
 * trigonometry or canvas reads are needed per pixel in the animation loop.
 */
function projection() {
  const points = new Float32Array(DISK * DISK * 5);
  const tilt = 0.21;
  let end = 0;
  for (let j = 0; j < DISK; ++j) {
    const y = (2 * j + 1) / DISK - 1;
    for (let i = 0; i < DISK; ++i) {
      const x = (2 * i + 1) / DISK - 1;
      const depth = 1 - x * x - y * y;
      if (depth <= 0) continue;
      const z = Math.sqrt(depth);
      const lat = y * Math.cos(tilt) - z * Math.sin(tilt);
      const lon = Math.atan2(x, z * Math.cos(tilt) + y * Math.sin(tilt));
      points[end++] = (j * DISK + i) * 4;
      points[end++] = Math.min(DISK - 1, Math.floor(((1 + lat) * DISK) / 2)) * WRAP;
      points[end++] = (0.5 + lon / TAU) * WRAP;
      points[end++] = x;
      points[end++] = z;
    }
  }
  return points.subarray(0, end);
}

function globe(family: Exclude<CelestialFamily, "astra">, points: Float32Array) {
  const map = surface(WRAP, DISK, true);
  const disk = surface(DISK);
  if (!map || !disk) return null;
  if (family === "terra") nightMap(map);
  else reliefMap(map, family === "sol");
  // Canvas readback may be disabled by browser privacy controls. Read only
  // the generated texture. Leave all picker controls usable if it is denied.
  let texture: Uint8ClampedArray;
  try {
    texture = map.getImageData(0, 0, WRAP, DISK).data;
  } catch {
    return null;
  }
  const image = disk.createImageData(DISK, DISK);
  const output = image.data;
  const corona = family === "sol" ? solarRays() : null;
  const rate = family === "luna" ? 11 : family === "sol" ? 34 : 20;
  return (g: Paint, effort: number, time: number) => {
    const offset = (time * rate + 114) % WRAP;
    const phase = 2.54 * (1 - effort);
    const dx = -Math.sin(phase),
      dz = Math.cos(phase);
    for (let k = 0; k < points.length; k += 5) {
      const index = points[k]!,
        row = points[k + 1]!,
        column = points[k + 2]! + offset;
      const x = points[k + 3]!,
        z = points[k + 4]!;
      const left = Math.floor(column);
      const a = (row + (left & (WRAP - 1))) * 4;
      const b = (row + ((left + 1) & (WRAP - 1))) * 4;
      // Interpolate in longitude for smooth sub-pixel rotation, including at the seam.
      const f = column - left;
      const red = texture[a]! * (1 - f) + texture[b]! * f;
      const green = texture[a + 1]! * (1 - f) + texture[b + 1]! * f;
      const blue = texture[a + 2]! * (1 - f) + texture[b + 2]! * f;
      if (family === "luna") {
        // A moving directional light makes the terminator follow the sphere.
        const light = 0.13 + 0.87 * Math.min(1, Math.max(0, (x * dx + z * dz) * 2.6));
        const albedo = (0.68 + z * 0.4 - x * 0.16) * light;
        output[index] = red * albedo;
        output[index + 1] = green * albedo + 2;
        output[index + 2] = blue * albedo + 9;
      } else if (family === "terra") {
        const city = 0.13 + 1.1 * effort;
        const rim = (1 - z) ** 2;
        output[index] = Math.min(20, red) + Math.max(0, red - 20) * city + 41 * rim;
        output[index + 1] = Math.min(45, green) + Math.max(0, green - 45) * city + 113 * rim;
        output[index + 2] = blue + 211 * rim;
      } else {
        output[index] = red;
        output[index + 1] = green - 49 * (1 - z);
        output[index + 2] = blue;
      }
      output[index + 3] = 255;
    }
    disk.putImageData(image, 0, 0);
    const radius = DISK / 2;
    if (corona) {
      g.save();
      g.rotate(time * 0.19);
      g.drawImage(corona, -ART_SIZE / 2, -ART_SIZE / 2);
      g.restore();
    } else {
      glow(g, 0, 0, 228, family === "terra" ? "#087df5" : "#a4cfff69");
    }
    g.drawImage(disk.canvas, -radius, -radius);
    if (family === "sol") {
      const edge = radius * (0.1 + effort * 1.95);
      g.save();
      g.beginPath();
      g.arc(0, 0, radius + 1, 0, TAU);
      g.clip();
      g.fillStyle = "#080810";
      g.beginPath();
      g.arc(edge, 0, radius, 0, TAU);
      g.fill();
      g.restore();
      g.globalAlpha = (1 - effort) ** 2;
      glow(g, edge - radius, 0, 54, "#fffabf");
      g.globalAlpha = 1;
    }
  };
}

function astra() {
  const galaxy = spiral();
  if (!galaxy) return null;
  return (g: Paint, effort: number, time: number) => {
    // The same spiral gradually expands out of a star-like low-effort core.
    const scale = 0.17 + effort * 0.83;
    g.save();
    g.rotate(0.35);
    g.scale(scale, 0.54 * scale);
    g.rotate(-time * 0.26);
    g.drawImage(galaxy, -ART_SIZE / 2, -ART_SIZE / 2);
    g.restore();
    g.globalAlpha = (1 - effort) ** 2;
    g.globalCompositeOperation = "lighter";
    glow(g, 0, 0, 30, "#fffffe");
    g.scale(1, 0.038);
    glow(g, 0, 0, 127, "#ffeefd");
    g.scale(0.038, 1 / 0.038);
    glow(g, 0, 0, 75, "#fffcf0");
  };
}

/**
 * One bounded cache per mounted picker. Each body is rendered once per tick,
 * even when 32 copies of it are moving along the Persistent orbit.
 */
export function createSceneArt() {
  let points: Float32Array | undefined;
  type Sprite = (effort: number, time: number) => HTMLCanvasElement;
  const sprites = new Map<CelestialFamily, Sprite | null>();
  return (family: CelestialFamily, effort: number, time: number) => {
    let sprite = sprites.get(family);
    if (sprite === undefined) {
      const g = surface(ART_SIZE);
      const paint = family === "astra" ? astra() : globe(family, (points ??= projection()));
      if (!g || !paint) {
        // A lost canvas must not retry a full texture build on every frame.
        sprites.set(family, null);
        return null;
      }
      let lastEffort = -1,
        lastTime = -1;
      sprite = (level, clock) => {
        // Side previews reuse a still frame. Their tiny texture details are
        // invisible until sliding into focus, and would triple the raster cost.
        if (level !== lastEffort || clock !== lastTime) {
          g.clearRect(0, 0, ART_SIZE, ART_SIZE);
          g.save();
          g.translate(ART_SIZE / 2, ART_SIZE / 2);
          paint(g, level, clock);
          g.restore();
          lastEffort = level;
          lastTime = clock;
        }
        return g.canvas;
      };
      sprites.set(family, sprite);
    }
    return sprite?.(effort, time) ?? null;
  };
}
