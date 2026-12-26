import {
  GitPluginRevision,
  InlineRenderPluginSource,
  MAX_INSTALLED_RENDER_PLUGINS,
  MAX_RENDER_PLUGIN_BYTES,
  RenderPluginId,
  type DevicePreferences,
} from "@cafecode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { range, percent, paint } from "./renderPluginPaint.ts";
import { Visuals, CardPreview, validPreview } from "./renderPluginVisuals.ts";
export {
  isVisualSignal,
  previewFrameTargets,
  simulationRuns,
  type VisualSignal,
  type Visuals,
  type VisualTarget,
  type CardPreview,
} from "./renderPluginVisuals.ts";
export {
  pluginSheet,
  syntaxScopes,
  type PluginLayout,
  type Sheet,
  type SheetRule,
} from "./renderPluginStylesheet.ts";
export type { PluginView } from "./renderPluginVisuals.ts";
export type { Paint, VectorPath } from "./renderPluginPaint.ts";
import { resolvePluginPackage, PluginVersion } from "./renderPluginPackage.ts";
import { readPluginZip } from "./renderPluginZip.ts";
export { readBehaviorPluginZip } from "./renderPluginZip.ts";
import { makePluginDocument } from "./renderPluginDocument.ts";
import { compactDarkTheme, DarkTheme } from "./renderPluginTheme.ts";
export type { DarkTheme } from "./renderPluginTheme.ts";

// Visual files declare public parts and paint. Only Cafe resolves DOM selectors and asset URLs.
// All numbers have finite bounds, including values decoded from persisted records.
const shape = Schema.Union([
  Schema.Literals(["pill", "ellipse", "rect"]),
  Schema.Array(Schema.Tuple([percent, percent])).check(
    Schema.isMinLength(3),
    Schema.isMaxLength(64),
  ),
]);
const frame = Schema.Struct({
  x: Schema.optionalKey(range(-200, 200)),
  y: Schema.optionalKey(range(-200, 200)),
  scaleX: Schema.optionalKey(range(0, 3)),
  scaleY: Schema.optionalKey(range(0, 3)),
  rotate: Schema.optionalKey(range(-360, 360)),
  opacity: Schema.optionalKey(range(0, 1)),
});
const animation = Schema.Struct({
  seconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
  offset: Schema.optionalKey(range(0, 60)),
  // Equal intervals, each an exact number of steps on the host's 24 Hz beat.
  frames: Schema.Array(frame).check(
    Schema.makeFilter((frames) => [2, 3, 4, 6, 8, 12].includes(frames.length)),
  ),
});
const layer = Schema.Struct({
  area: Schema.optionalKey(Schema.Literals(["bar", "edge"])),
  x: Schema.optionalKey(percent),
  y: Schema.optionalKey(percent),
  width: Schema.optionalKey(range(1, 400)),
  height: Schema.optionalKey(range(1, 100)),
  minWidth: Schema.optionalKey(range(0, 200)),
  paint,
  darkPaint: Schema.optionalKey(paint),
  shape: Schema.optionalKey(shape),
  animation: Schema.optionalKey(animation),
});
const label = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u),
  Schema.makeFilter((value) => value === value.trim()),
);
const manifest = Schema.Struct({
  // Existing device snapshots predate package versions.
  format: Schema.Literal(1),
  version: Schema.optionalKey(PluginVersion),
  id: RenderPluginId,
  name: label.check(Schema.isMaxLength(64)),
  description: Schema.optionalKey(label.check(Schema.isMaxLength(240))),
  preview: Schema.optionalKey(CardPreview),
  slots: Schema.Struct({
    visuals: Schema.optionalKey(Visuals),
    progressFill: Schema.optionalKey(
      Schema.Array(layer).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
    ),
    darkTheme: Schema.optionalKey(DarkTheme),
  }).check(
    Schema.makeFilter((slots) => !!slots.progressFill || !!slots.darkTheme || !!slots.visuals),
  ),
}).check(Schema.makeFilter(({ slots, preview }) => !preview || validPreview(preview, slots)));
export type RenderPlugin = typeof manifest.Type;
export type RenderSlot = "progressFill";
export type RenderLayer = typeof layer.Type;
export type RenderFrame = typeof frame.Type;

// A tracked copy is one device-owned record. The review decoder below accepts
// only the manifest, so no ZIP can grant itself a network source or consent.
const tracking = Schema.Struct({ revision: GitPluginRevision, autoUpdate: Schema.Boolean });
export type PluginTracking = typeof tracking.Type;
const tracked = Schema.Struct({ git: tracking, plugin: manifest }).check(
  Schema.makeFilter(
    ({ git, plugin }) =>
      !!plugin.version &&
      (git.revision.tagVersion === null || git.revision.tagVersion === plugin.version),
  ),
);
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([manifest, tracked])));
const encodeTracked = Schema.encodeSync(Schema.fromJsonString(tracked));
const fitsInline = Schema.is(InlineRenderPluginSource);
const fileChunkBytes = 128 * 1024;
function decodeDocument(source: string | null) {
  return source === null ? null : Option.getOrNull(decode(source, { onExcessProperty: "error" }));
}

// Internal device snapshots only. All user-supplied files go through ZIP review.
function parseStoredPlugin(source: string) {
  if (source.length > MAX_RENDER_PLUGIN_BYTES) return null;
  if (source.length <= fileChunkBytes) return decodeDocument(source);
  const document = makePluginDocument();
  const encoder = new TextEncoder();
  let bytes = 0;
  for (let start = 0; start < source.length;) {
    let end = Math.min(source.length, start + fileChunkBytes);
    // Do not split a UTF-16 pair when counting the input bytes.
    const last = source.charCodeAt(end - 1);
    if (end < source.length && last >= 0xd800 && last <= 0xdbff) end--;
    const chunk = source.slice(start, end);
    bytes += encoder.encode(chunk).byteLength;
    if (bytes > MAX_RENDER_PLUGIN_BYTES || !document.append(chunk)) return null;
    start = end;
  }
  return decodeDocument(document.finish());
}

export function parseRenderPlugin(source: string): RenderPlugin | null {
  const document = parseStoredPlugin(source);
  return document && "git" in document ? document.plugin : document;
}

export type RenderPluginReview =
  | { kind: "invalid" | "oversize" | "unreadable" }
  | { kind: "review"; source: string; plugin: RenderPlugin };

const validateSnapshot = Schema.decodeUnknownOption(manifest);
const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(manifest));

// A package is reviewed exactly once. Keep the validated render snapshot for
// synchronous hydration, never the raw archive or a path to the original file.
export async function reviewRenderPluginFile(file: Blob): Promise<RenderPluginReview> {
  if (file.size > MAX_RENDER_PLUGIN_BYTES) return { kind: "oversize" };
  try {
    const files = await readPluginZip(file);
    const validated = validateSnapshot(resolvePluginPackage(files), { onExcessProperty: "error" });
    if (Option.isNone(validated)) return { kind: "invalid" };
    const plugin = validated.value;
    const theme = plugin.slots.darkTheme;
    const source = encodeSnapshot(
      theme
        ? { ...plugin, slots: { ...plugin.slots, darkTheme: compactDarkTheme(theme) } }
        : plugin,
    );
    const reviewed = fitsInline(source) ? parseRenderPlugin(source) : null;
    return reviewed ? { kind: "review", plugin: reviewed, source } : { kind: "invalid" };
  } catch (error) {
    return {
      kind:
        error instanceof DOMException &&
        (error.name === "NotReadableError" || error.name === "NotFoundError")
          ? "unreadable"
          : "invalid",
    };
  }
}

export interface InstalledPlugin {
  readonly source: string;
  readonly plugin: RenderPlugin | null;
  readonly git?: PluginTracking;
}

export function trackedPluginSource(plugin: RenderPlugin, git: PluginTracking): string | null {
  const record = { plugin, git };
  if (!Schema.is(tracked)(record)) return null;
  const source = encodeTracked(record);
  return fitsInline(source) && parseStoredPlugin(source) ? source : null;
}

// Keep unreadable copies removable. An ambiguous ID must never get to
// substitute a different file for one the user previously switched on.
export function readPluginLibrary(sources: readonly string[]): InstalledPlugin[] {
  const entries = sources.slice(0, MAX_INSTALLED_RENDER_PLUGINS).map((source) => {
    const document = parseStoredPlugin(source);
    return document && "git" in document
      ? { source, plugin: document.plugin, git: document.git }
      : { source, plugin: document };
  });
  return entries.map((entry) =>
    entry.plugin &&
    entries.some((other) => other !== entry && other.plugin?.id === entry.plugin?.id)
      ? { source: entry.source, plugin: null }
      : entry,
  );
}

export const MAX_ACTIVE_LAYERS = 32;
export function activeRenderPlugins(
  library: readonly InstalledPlugin[],
  ids: readonly string[],
): RenderPlugin[] {
  const active: RenderPlugin[] = [];
  let layers = 0;
  let hasTheme = false;
  for (const { plugin } of library) {
    if (!plugin || !ids.includes(plugin.id)) continue;
    if (plugin.slots.darkTheme) {
      if (hasTheme) return [];
      hasTheme = true;
    }
    layers +=
      (plugin.slots.progressFill?.length ?? 0) + (plugin.slots.visuals?.layers?.length ?? 0);
    if (layers > MAX_ACTIVE_LAYERS) return [];
    active.push(plugin);
  }
  return active;
}

type LibraryPatch = Pick<DevicePreferences, "installedRenderPlugins" | "enabledRenderPlugins">;

// An install, replacement or removal retires the old opt-in atomically,
// including an enabled ID left behind by an earlier built-in plugin.
export function changePluginLibrary(
  library: readonly InstalledPlugin[],
  enabled: readonly string[],
  change:
    | { kind: "install"; source: string; plugin: RenderPlugin }
    | { kind: "remove"; entry: InstalledPlugin },
): LibraryPatch | null {
  if (change.kind === "install" && !fitsInline(change.source)) return null;
  const id = change.kind === "install" ? change.plugin.id : change.entry.plugin?.id;
  const index =
    change.kind === "install"
      ? library.findIndex((entry) => entry.plugin?.id === id)
      : library.indexOf(change.entry);
  const sources = library.map((entry) => entry.source);
  if (change.kind === "remove") {
    if (index < 0) return null;
    sources.splice(index, 1);
  } else if (index >= 0) {
    sources[index] = change.source;
  } else {
    if (sources.length >= MAX_INSTALLED_RENDER_PLUGINS) return null;
    sources.push(change.source);
  }
  return {
    installedRenderPlugins: sources,
    enabledRenderPlugins: activeRenderPlugins(library, enabled)
      .map((plugin) => plugin.id)
      .filter((key) => key !== id),
  };
}
