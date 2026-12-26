import { RenderPluginId, RenderPluginVersion } from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { makePluginDocument } from "./renderPluginDocument.ts";
import {
  MAX_TITLE_BAR_WEBP_CHARS,
  MAX_PLUGIN_WEBP_CHARS,
  PressedHeight,
} from "./renderPluginTheme.ts";

export const PluginVersion = RenderPluginVersion;
const path = Schema.String.check(Schema.isMaxLength(240));
const optional = Schema.optionalKey;
const manifest = Schema.Struct({
  format: Schema.Literal(2),
  id: RenderPluginId,
  version: PluginVersion,
  name: Schema.String,
  description: optional(Schema.String),
  visualApi: Schema.Literal(1),
  preview: optional(path),
  contributes: Schema.Struct({
    darkTheme: optional(path),
    visuals: optional(path),
    stylesheet: optional(path),
    images: optional(
      Schema.Array(Schema.Struct({ id: RenderPluginId, file: path })).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(16),
      ),
    ),
    progressFill: optional(path),
  }),
});

const name = RenderPluginId;
const corners = Schema.Tuple([name, name, name, name]);
const tile = Schema.Tuple([name, Schema.Int, Schema.Int]);
const theme = Schema.Struct({
  palette: path,
  symbols: Schema.Array(path).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  titleBar: optional(path),
  wallpaper: Schema.Union([Schema.Literals(["grid", "diamond-grid"]), tile]),
  sidebarStars: optional(tile),
  toolCorners: corners,
  composerCorners: corners,
  spinner: name,
  cornerSparkle: optional(name),
  railCompanion: optional(
    Schema.Struct({
      body: name,
      foreground: name,
      dream: name,
      badge: name,
      pressed: optional(Schema.Tuple([name, name, name])),
      pressedHeight: optional(PressedHeight),
      running: optional(Schema.Struct({ wake: path, awake: path, sleep: path })),
    }),
  ),
  typeface: optional(Schema.Literals(["rounded", "system"])),
  chrome: optional(Schema.Literal("pixel")),
  spinnerMotion: optional(Schema.Literal("sweep")),
});
const drawing = Schema.Array(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(5))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);
const sheet = Schema.Array(Schema.Tuple([name, drawing])).check(Schema.isMaxLength(64));
const poses = Schema.Array(drawing).check(Schema.isMaxLength(13));
const strict = { onExcessProperty: "error" } as const;
const readManifest = Schema.decodeUnknownSync(manifest);
const readTheme = Schema.decodeUnknownSync(theme);
const readSheet = Schema.decodeUnknownSync(sheet);
const readPoses = Schema.decodeUnknownSync(poses);
const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid visual plugin package");
}

// Resolve names in sheet order. Final validation of the entire resolved drawing
// graph (including unreachable symbols) belongs to the renderer schema.
function compileTheme(
  value: unknown,
  json: (path: string) => unknown,
  read: (path: string) => Uint8Array,
) {
  const {
    palette,
    symbols: sheets,
    titleBar,
    wallpaper,
    sidebarStars,
    toolCorners,
    composerCorners,
    spinner,
    cornerSparkle,
    railCompanion,
    ...base
  } = readTheme(value, strict);
  const ids = new Map<string, number>();
  const symbols: unknown[] = [];
  function resolve(key: unknown) {
    check(typeof key === "string");
    const index = ids.get(key);
    check(index !== undefined);
    return index;
  }
  function append(marks: typeof drawing.Type) {
    check(symbols.length < 64);
    const resolved = marks.map((mark) =>
      mark.length === 5 ? [resolve(mark[0]), ...mark.slice(1)] : mark,
    );
    return symbols.push(resolved) - 1;
  }
  for (const path of sheets) {
    for (const [key, marks] of readSheet(json(path), strict)) {
      check(!ids.has(key));
      ids.set(key, append(marks));
    }
  }
  function placement([id, w, h]: typeof tile.Type) {
    return [resolve(id), w, h];
  }
  function poseStrip(running: NonNullable<NonNullable<typeof railCompanion>["running"]>) {
    const strip: number[][] = [];
    for (const [part, count] of [
      ["wake", 13],
      ["awake", 4],
      ["sleep", 4],
    ] as const) {
      const frames = readPoses(json(running[part]), strict);
      check(frames.length === count);
      for (const frame of frames) strip.push([append(frame), strip.length * 52, 0, 1, 0]);
    }
    check(symbols.length < 64);
    return symbols.push(strip) - 1;
  }
  let titleBarWebp: string | undefined;
  if (titleBar !== undefined) {
    check(titleBar.endsWith(".webp"));
    const bytes = read(titleBar);
    check(bytes.length <= (MAX_TITLE_BAR_WEBP_CHARS * 3) / 4);
    titleBarWebp = globalThis.btoa(String.fromCharCode(...bytes));
  }
  return {
    ...base,
    colors: json(palette),
    symbols,
    wallpaper: typeof wallpaper === "string" ? wallpaper : placement(wallpaper),
    ...(titleBarWebp !== undefined ? { titleBarWebp } : {}),
    ...(sidebarStars ? { sidebarStars: placement(sidebarStars) } : {}),
    ...(cornerSparkle !== undefined ? { cornerSparkle: resolve(cornerSparkle) } : {}),
    toolCorners: toolCorners.map(resolve),
    composerCorners: composerCorners.map(resolve),
    spinner: resolve(spinner),
    ...(railCompanion
      ? {
          railCompanion: {
            body: resolve(railCompanion.body),
            foreground: resolve(railCompanion.foreground),
            dream: resolve(railCompanion.dream),
            badge: resolve(railCompanion.badge),
            ...(railCompanion.pressedHeight !== undefined
              ? { pressedHeight: railCompanion.pressedHeight }
              : {}),
            ...(railCompanion.pressed
              ? { pressed: append(railCompanion.pressed.map((key, i) => [key, 52 * i, 0, 1, 0])) }
              : {}),
            ...(railCompanion.running ? { running: poseStrip(railCompanion.running) } : {}),
          },
        }
      : {}),
  };
}

// Single-use references bound repeated parsing and keep unused artwork, nested
// plugins and misspelled filenames out of otherwise valid packages.
export function resolvePluginPackage(files: ReadonlyMap<string, Uint8Array>) {
  const remaining = new Map(files);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  function read(path: string) {
    const bytes = remaining.get(path);
    check(bytes !== undefined);
    remaining.delete(path);
    return bytes;
  }
  function json(path: string, limit = 8 * 1024 * 1024) {
    const bytes = read(path);
    check(path.endsWith(".json") && bytes.length <= limit);
    const document = makePluginDocument();
    for (let i = 0; i < bytes.length; i += 131072) {
      const end = i + 131072;
      check(
        document.append(decoder.decode(bytes.subarray(i, end), { stream: end < bytes.length })),
      );
    }
    const text = document.finish();
    check(text !== null);
    return readJson(text);
  }
  const { id, version, name, description, preview, contributes } = readManifest(
    json("manifest.json", 16384),
    strict,
  );
  const { darkTheme, visuals, progressFill, stylesheet, images } = contributes;
  const resolved = visuals !== undefined ? json(visuals) : {};
  check(typeof resolved === "object" && resolved !== null && !Array.isArray(resolved));
  if (stylesheet !== undefined) {
    check(stylesheet.endsWith(".css") && !Object.hasOwn(resolved, "stylesheet"));
    const bytes = read(stylesheet);
    check(bytes.length <= 49152);
    Object.assign(resolved, { stylesheet: decoder.decode(bytes) });
  }
  if (images) {
    check(!Object.hasOwn(resolved, "images"));
    Object.assign(resolved, {
      images: images.map(({ id, file }) => {
        check(file.endsWith(".webp"));
        const bytes = read(file);
        check(bytes.length <= (MAX_PLUGIN_WEBP_CHARS * 3) / 4);
        return { id, webp: globalThis.btoa(String.fromCharCode(...bytes)) };
      }),
    });
  }
  const snapshot = {
    format: 1,
    id,
    version,
    name,
    ...(description !== undefined ? { description } : {}),
    ...(preview !== undefined ? { preview: json(preview, 16384) } : {}),
    slots: {
      ...(darkTheme !== undefined ? { darkTheme: compileTheme(json(darkTheme), json, read) } : {}),
      ...(visuals !== undefined || stylesheet !== undefined || images ? { visuals: resolved } : {}),
      ...(progressFill !== undefined ? { progressFill: json(progressFill) } : {}),
    },
  };
  check(!remaining.size);
  return snapshot;
}
