// Illustration coordinates are CSS points in a 408 × 256 view. The camera
// rolls around the origin, so the disk extends past the edges of the canvas.
// This module never reads account, model or thread data.
type Ink = CanvasRenderingContext2D;
const tau = Math.PI * 2;

function randomSequence() {
  let state = 67341;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function glow(c: Ink, x: number, y: number, rx: number, ry: number, color: string, alpha: number) {
  c.save();
  c.translate(x, y);
  c.scale(rx, ry);
  c.globalAlpha *= alpha;
  const light = c.createRadialGradient(0, 0, 0, 0, 0, 1);
  light.addColorStop(0, color);
  light.addColorStop(1, "transparent");
  c.fillStyle = light;
  c.fillRect(-1, -1, 2, 2);
  c.restore();
}

function flare(c: Ink, x: number, y: number, size: number) {
  glow(c, x, y, 10 * size, 10 * size, "#a2caff", 0.24);
  glow(c, x, y, size * 7, size * 0.5, "#ffffff", 0.85);
  glow(c, x, y, size * 0.5, size * 5, "#ffffff", 0.9);
  glow(c, x, y, size * 1.65, size * 1.65, "#ffffff", 1);
}

// The front half of each inclined orbit crosses the silhouette. On its far
// side, bend light over the pole with a weaker mirrored image underneath.
function orbit(
  c: Ink,
  radius: number,
  start: number,
  end: number,
  height: number,
  image: number,
  steps: number,
) {
  c.beginPath();
  for (let i = 0; i <= steps; i++) {
    const a = start + ((end - start) * i) / steps;
    const x = radius * Math.cos(a);
    const s = Math.sin(a);
    const y =
      s >= 0 ? s * (radius * 0.105 + 4) : s * (radius * 0.07 + 55 / (1 + (x / 70) ** 2)) * image;
    c.lineTo(x, y + height);
  }
  c.stroke();
}

// Bake the fine-grained continuous filaments once. Only the traveling
// knots of light and the camera transform need recalculation on each frame.
function makeDisk() {
  const layer = document.createElement("canvas");
  layer.width = 1200;
  layer.height = 480;
  const c = layer.getContext("2d");
  if (!c) return;
  const rand = randomSequence();
  c.setTransform(2, 0, 0, 2, 600, 240);
  c.globalCompositeOperation = "lighter";
  glow(c, 0, 6, 285, 29, "#a7b8ff", 0.15);
  glow(c, -68, 3, 92, 37, "#aacfff", 0.46);
  glow(c, 85, 3, 111, 21, "#ffc7a6", 0.24);
  for (let i = 0; i < 720; i++) {
    const t = rand();
    const r = 82 + 235 * t * t;
    const height = (rand() + rand() - 1) * (4 + 16 * t);
    c.lineWidth = 0.28 + rand() ** 4 * 2.4;
    c.strokeStyle = rand() > 0.35 ? "#a6cbff" : "#ffceb3";
    c.globalAlpha = (0.008 + 0.075 * rand() ** 4) * (1 - 0.47 * t);
    orbit(c, r, 0, tau, height, 1, 172);
    c.globalAlpha *= 0.45;
    orbit(c, r, Math.PI, tau, -height, -0.91, 86);
  }
  // A bright inner edge with separated spectral fringes keeps the
  // structure legible even when the scene is a small settings tile.
  for (let i = 0; i < 92; i++) {
    const radius = 80 + 24 * rand();
    const start = rand() * tau;
    const thickness = rand();
    c.globalAlpha = 0.12 + 0.3 * thickness;
    c.lineWidth = 0.3 + thickness * 0.4;
    c.strokeStyle = i % 3 === 0 ? "#ffc996" : "#c7ddff";
    orbit(c, radius, start, start + rand() * 1.5, rand() * 2 - 1, 1, 32);
  }
  return layer;
}

export function createHorizonArt(c: Ink) {
  const rand = randomSequence();
  const disk = makeDisk();
  const stars = Array.from({ length: 570 }, () => ({
    x: (rand() - 0.5) * 500,
    y: (rand() - 0.5) * 334,
    luma: rand() ** 3,
    phase: rand() * tau,
  }));
  const lights = Array.from({ length: 116 }, () => {
    const radius = 82 + 212 * rand() ** 2;
    return {
      radius,
      phase: rand() * tau,
      velocity: (90 / radius) ** 1.5,
      height: (rand() - 0.5) * 9,
      length: 0.02 + rand() ** 3 * 0.7,
      width: 0.24 + rand() * 0.68,
    };
  });
  return (effort: number, spectrum: number, time: number, tint: string) => {
    const { width, height } = c.canvas;
    const scale = Math.max(width / 408, height / 256);
    c.setTransform(scale, 0, 0, scale, width / 2, height / 2);
    c.save();
    c.fillStyle = "#030508";
    c.fillRect(-205, -129, 410, 258);
    c.globalCompositeOperation = "lighter";
    glow(c, 55, -62, 223, 162, tint, 0.12 + 0.08 * effort);
    glow(c, -115, 99, 208, 90, "#455c92", 0.23);
    c.fillStyle = "#e6f0ff";
    for (const star of stars) {
      c.globalAlpha = (0.13 + star.luma * 0.68) * (0.83 + 0.17 * Math.sin(time + star.phase));
      const size = 0.35 + star.luma * 0.86;
      c.fillRect(star.x + Math.sin(star.phase + time * 0.18) * 2, star.y, size, size);
    }
    c.globalAlpha = 0.88;
    flare(c, -147, -65, 0.95);
    flare(c, 126, 69, 1.25);
    flare(c, 88, -93, 0.66);

    const zoom = 0.78 + 0.32 * effort + 0.055 * spectrum;
    c.rotate(-0.06 - 0.17 * spectrum - effort * 0.19 + 0.022 * Math.sin(time * 0.29));
    c.scale(zoom, zoom);
    const cool = "rgb(" + (235 - 116 * spectrum) + " 190 255)";
    glow(c, -36, -11, 156, 121, cool, 0.16 + 0.23 * effort);
    glow(c, 46, 6, 139, 96, tint, 0.23);
    // The thin photon ring stays sharp while the broad corona brightens.
    const ring = c.createRadialGradient(0, 0, 49, 0, 0, 88);
    ring.addColorStop(0, "transparent");
    ring.addColorStop(0.11, "#78acff3a");
    ring.addColorStop(0.14, "#f9fdff");
    ring.addColorStop(0.16, "#d3eaffad");
    ring.addColorStop(0.22, "#72a1ff47");
    ring.addColorStop(1, "transparent");
    c.fillStyle = ring;
    c.fillRect(-89, -89, 178, 178);
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
    c.beginPath();
    c.arc(0, 0, 53.5, 0, tau);
    c.fillStyle = "#010104";
    c.fill();

    c.globalCompositeOperation = "lighter";
    c.globalAlpha = 0.71 + 0.29 * effort;
    if (disk) c.drawImage(disk, -300, -120, 600, 240);
    // Differential rotation moves inner paths faster. The integrated phase
    // keeps the particles in place through changes in orbital speed.
    for (const [index, knot] of lights.entries()) {
      const a = knot.phase - time * knot.velocity;
      c.globalAlpha = (0.45 + 0.38 * effort) * (0.68 - 0.3 * Math.cos(a));
      c.strokeStyle = index % 4 === 0 ? tint : index % 3 === 0 ? "#ffcf9a" : "#c8e6ff";
      c.lineWidth = knot.width;
      orbit(c, knot.radius, a, a + knot.length, knot.height, 1, 12);
    }
    // The approaching limb blooms into a fine horizontal diffraction spike.
    c.globalAlpha = 0.65 + 0.32 * effort;
    const beacon = -71 + Math.sin(time * 0.7) * 3;
    glow(c, beacon, 7, 118, 2.5, cool, 0.97);
    glow(c, beacon, 7, 51, 17, "#baddff", 0.68);
    flare(c, beacon, 7, 2.4);
    c.restore();

    const edge = c.createRadialGradient(0, 0, 92, 0, 0, 243);
    edge.addColorStop(0, "transparent");
    edge.addColorStop(1, "rgba(0, 1, 6, 0.97)");
    c.fillStyle = edge;
    c.fillRect(-205, -129, 410, 258);
  };
}
