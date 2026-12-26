import * as Schema from "effect/Schema";
import { range as bounded, palette, luminance, vectorPath } from "./renderPluginPaint.ts";

// An image is an ordered list of painted paths and placements of earlier symbols.
// The serialized document contains no SVG markup, names, paint servers or links.
const index = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 63 }));
export const PressedHeight = Schema.Int.check(Schema.isBetween({ minimum: 24, maximum: 42 }));
// The title strip accepts only a single bounded VP8 key frame. Check the
// container, dimensions and base64 alphabet before ever building a data URL.
// Extended WebP (metadata, animation, or a second image) is not admitted.
export const MAX_TITLE_BAR_WEBP_CHARS = 12_288;
export const MAX_PLUGIN_WEBP_CHARS = 65536;
export function validPluginWebp(encoded: string) {
  return validWebp(encoded, MAX_PLUGIN_WEBP_CHARS, 1024);
}
function validTitleBarWebp(encoded: string) {
  return validWebp(encoded, MAX_TITLE_BAR_WEBP_CHARS, 256);
}
function validWebp(encoded: string, limit: number, maxHeight: number): boolean {
  if (encoded.length > limit || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  try {
    const raw = globalThis.atob(encoded);
    if (
      raw.length < 30 ||
      globalThis.btoa(raw) !== encoded ||
      !raw.startsWith("RIFF") ||
      raw.slice(8, 16) !== "WEBPVP8 " ||
      raw.slice(23, 26) !== "\x9d\x01\x2a"
    )
      return false;
    const view = new DataView(Uint8Array.from(raw, (ch) => ch.charCodeAt(0)).buffer);
    const size = view.getUint32(16, true);
    const width = view.getUint16(26, true);
    const height = view.getUint16(28, true);
    // Only visible keyframes in VP8 profiles 0–3. Encoded dimensions
    // include scaling flags in their high bits, so reject those too.
    const frameTag = view.getUint32(20, true) & 0xffffff;
    return (
      view.getUint32(4, true) === raw.length - 8 &&
      size + (size % 2) + 20 === raw.length &&
      (frameTag & 0x19) === 0x10 &&
      frameTag >>> 5 > 0 &&
      frameTag >>> 5 < size - 10 &&
      width >= 1 &&
      width <= 1024 &&
      height >= 1 &&
      height <= maxHeight
    );
  } catch {
    return false;
  }
}

const coord = bounded(-2048, 2048);
const mark = Schema.Union([
  vectorPath,
  Schema.Tuple([index, coord, coord, bounded(0.01, 4), bounded(-360, 360)]),
]);
const corners = Schema.Tuple([index, index, index, index]);
const extent = Schema.Int.check(Schema.isBetween({ minimum: 24, maximum: 2048 }));
const artwork = Schema.Tuple([index, extent, extent]);
export const DarkTheme = Schema.Struct({
  colors: palette.check(
    Schema.makeFilter(({ canvas, panel, card, sidebar, text, muted, accent, highlight }) => {
      // Preserve readable labels, including the switch to disable a theme.
      const ground = Math.max(...[canvas, panel, card, sidebar ?? panel].map(luminance));
      const light = Math.min(...[text, muted, accent, highlight].map(luminance));
      return ground <= 0.04 && (light + 0.05) / (ground + 0.05) >= 4.5;
    }),
  ),
  symbols: Schema.Array(
    Schema.Array(mark).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  wallpaper: Schema.Union([Schema.Literals(["grid", "diamond-grid"]), artwork]),
  titleBarWebp: Schema.optionalKey(Schema.String.check(Schema.makeFilter(validTitleBarWebp))),
  sidebarStars: Schema.optionalKey(artwork),
  cornerSparkle: Schema.optionalKey(index),
  railCompanion: Schema.optionalKey(
    Schema.Struct({
      body: index,
      foreground: index,
      dream: index,
      badge: index,
      pressed: Schema.optionalKey(index),
      pressedHeight: Schema.optionalKey(PressedHeight),
      running: Schema.optionalKey(index),
    }),
  ),
  chrome: Schema.optionalKey(Schema.Literal("pixel")),
  typeface: Schema.optionalKey(Schema.Literals(["rounded", "system"])),
  spinnerMotion: Schema.optionalKey(Schema.Literal("sweep")),
  toolCorners: corners,
  composerCorners: corners,
  spinner: index,
}).check(
  Schema.makeFilter(
    ({
      symbols,
      wallpaper,
      sidebarStars,
      cornerSparkle,
      railCompanion,
      toolCorners,
      composerCorners,
      spinner,
    }) => {
      // The file size alone cannot bound recursive drawing work. Count placements,
      // painted paths and path data before expanding even one shared drawing.
      const costs: number[] = [];
      const depths: number[] = [];
      for (const symbol of symbols) {
        let cost = 0;
        let depth = 1;
        for (const item of symbol) {
          const ref = item[0];
          if (typeof ref === "number") {
            if (ref >= costs.length) return false;
            cost += 80 + costs[ref]!;
            depth = Math.max(depth, 1 + depths[ref]!);
          } else {
            cost += 100 + String(item[1]).length;
          }
        }
        if (depth > 6 || cost > 96 * 1024) return false;
        costs.push(cost);
        depths.push(depth);
      }
      const outputs = [...toolCorners, ...composerCorners, spinner];
      if (typeof wallpaper !== "string") outputs.push(wallpaper[0]);
      if (sidebarStars) outputs.push(sidebarStars[0]);
      if (cornerSparkle !== undefined) outputs.push(cornerSparkle);
      if (railCompanion) {
        const { pressedHeight, ...drawings } = railCompanion;
        if (pressedHeight !== undefined && drawings.pressed === undefined) return false;
        outputs.push(...Object.values(drawings));
      }
      return outputs.reduce((sum, i) => sum + (costs[i] ?? Infinity), 0) <= 128 * 1024;
    },
  ),
);

export type DarkTheme = typeof DarkTheme.Type;

// Run after validating even the unused symbols.
// Keep shared dependencies once, before every symbol that refers to them.
export function compactDarkTheme(theme: DarkTheme): DarkTheme {
  const symbols: Array<DarkTheme["symbols"][number]> = [];
  const ids = new Map<number, number>();
  function use(id: number): number {
    const previous = ids.get(id);
    if (previous !== undefined) return previous;
    const symbol = theme.symbols[id]!.map((item): typeof mark.Type =>
      item.length === 5 ? [use(item[0]), item[1], item[2], item[3], item[4]] : item,
    );
    const next = symbols.push(symbol) - 1;
    ids.set(id, next);
    return next;
  }
  const tile = ([id, w, h]: typeof artwork.Type): typeof artwork.Type => [use(id), w, h];
  const frame = ([a, b, c, d]: typeof corners.Type): typeof corners.Type => [
    use(a),
    use(b),
    use(c),
    use(d),
  ];
  const rail = theme.railCompanion;
  return {
    ...theme,
    symbols,
    wallpaper: typeof theme.wallpaper === "string" ? theme.wallpaper : tile(theme.wallpaper),
    toolCorners: frame(theme.toolCorners),
    composerCorners: frame(theme.composerCorners),
    spinner: use(theme.spinner),
    ...(theme.sidebarStars ? { sidebarStars: tile(theme.sidebarStars) } : {}),
    ...(theme.cornerSparkle !== undefined ? { cornerSparkle: use(theme.cornerSparkle) } : {}),
    ...(rail
      ? {
          railCompanion: {
            ...rail,
            body: use(rail.body),
            foreground: use(rail.foreground),
            dream: use(rail.dream),
            badge: use(rail.badge),
            ...(rail.pressed !== undefined ? { pressed: use(rail.pressed) } : {}),
            ...(rail.running !== undefined ? { running: use(rail.running) } : {}),
          },
        }
      : {}),
  };
}
