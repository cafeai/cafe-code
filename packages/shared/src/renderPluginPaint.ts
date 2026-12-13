import * as Schema from "effect/Schema";
export const range = (minimum: number, maximum: number) =>
  Schema.Number.check(Schema.isBetween({ minimum, maximum }));
export const percent = range(0, 100);
export const color = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}([a-fA-F0-9]{2})?$/));
const colors = Schema.Array(color).check(Schema.isMinLength(2), Schema.isMaxLength(8));
export const paint = Schema.Union([
  color,
  Schema.Struct({ kind: Schema.Literal("linear"), angle: range(-360, 360), colors }),
  Schema.Struct({ kind: Schema.Literal("radial"), x: percent, y: percent, colors }),
]);
export type Paint = typeof paint.Type;

const fill = Schema.Union([color, Schema.Literal("none")]);
// One explicit command per segment. Limit both token sizes and coordinates
// before passing path data to an image decoder. No XML or CSS syntax.
const arity = new Map(Object.entries({ M: 2, L: 2, H: 1, V: 1, Q: 4, C: 6, A: 7, Z: 0 }));
function validPath(path: string): boolean {
  if (!/^M[MLHVQCAlmhvqcaZz\d. -]+$/.test(path)) return false;
  return path.split(/(?=[a-z])/i).every((segment) => {
    const command = segment[0]!.toUpperCase();
    const raw = segment.slice(1).trim();
    if (command === "Z") return raw.length === 0;
    const args = raw.split(/ +|(?=-)/);
    if (
      args.length !== arity.get(command) ||
      !args.every(
        (n) => /^-?(?:\d{1,4}(?:\.\d{1,4})?|\.\d{1,4})$/.test(n) && Math.abs(Number(n)) <= 4096,
      )
    )
      return false;
    return (
      command !== "A" ||
      (Number(args[0]) >= 0 &&
        Number(args[1]) >= 0 &&
        (args[3] === "0" || args[3] === "1") &&
        (args[4] === "0" || args[4] === "1"))
    );
  });
}
const geometry = Schema.String.check(Schema.isMaxLength(2048), Schema.makeFilter(validPath));
export const vectorPath = Schema.Union([
  Schema.Tuple([color, geometry]),
  Schema.Tuple([fill, geometry, color, range(0.1, 24)]),
]);
export type VectorPath = typeof vectorPath.Type;

export const solid = Schema.String.check(Schema.isPattern(/^#[\da-fA-F]{6}$/));
export const palette = Schema.Struct({
  sidebar: Schema.optionalKey(solid),
  canvas: solid,
  panel: solid,
  card: solid,
  text: solid,
  muted: solid,
  accent: solid,
  highlight: solid,
});

export function luminance(hex: string): number {
  function channel(start: number) {
    const n = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
