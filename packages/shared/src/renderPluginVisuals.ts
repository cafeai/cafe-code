import * as Schema from "effect/Schema";
import { range, solid, luminance, palette, vectorPath } from "./renderPluginPaint.ts";
import {
  fontPreset,
  styleColor,
  styleForeground,
  stylePaint,
  themeTokens,
} from "./renderPluginTokens.ts";
import type { DarkTheme } from "./renderPluginTheme.ts";

import {
  signals,
  targets,
  containers,
  mounts,
  globalSurfaces,
  state,
  isVisualSignal,
  type VisualTarget,
} from "./renderPluginTargets.ts";
export { isVisualSignal, type VisualSignal, type VisualTarget } from "./renderPluginTargets.ts";
import { pluginSheet, parseStylesheet } from "./renderPluginStylesheet.ts";
import { validPluginWebp } from "./renderPluginTheme.ts";

const optional = Schema.optionalKey;
const identifier = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,47}$/));
const mode = Schema.Literals(["light", "dark"]);
const anchors = Schema.Literals([
  "top-left",
  "top",
  "top-right",
  "left",
  "center",
  "right",
  "bottom-left",
  "bottom",
  "bottom-right",
]);

const local = { scheme: optional(mode) };
const reactive = { ...local, state: optional(state) };
const paintRule = Schema.Struct({
  target: Schema.Literals(targets),
  within: optional(Schema.Literals(containers)),
  ...reactive,
  tokens: optional(themeTokens),
  background: optional(stylePaint),
  foreground: optional(styleForeground),
  border: optional(styleColor),
  radius: optional(range(0, 32)),
  glow: optional(styleColor),
  edge: optional(
    Schema.Struct({
      side: Schema.Literals(["top", "right", "bottom", "left"]),
      size: range(1, 6),
      color: styleColor,
    }),
  ),
  font: optional(fontPreset),
  pattern: optional(
    Schema.Struct({
      art: identifier,
      size: range(8, 1024),
      repeat: optional(Schema.Literals(["tile", "once", "horizontal", "vertical"])),
    }),
  ),
}).check(
  Schema.makeFilter(
    ({ target, within, scheme: _scheme, state: _state, ...declarations }) =>
      Object.keys(declarations).length > 0 && (!within || (target !== "app" && target !== within)),
  ),
);

const colors = Schema.Struct({ scheme: mode, colors: palette }).check(
  Schema.makeFilter(({ scheme, colors: c }) => {
    const fg = [c.text, c.muted, c.accent, c.highlight].map(luminance);
    const bg = [c.canvas, c.panel, c.card, c.sidebar ?? c.panel].map(luminance);
    const light = scheme === "light" ? bg : fg;
    const dark = scheme === "light" ? fg : bg;
    return (Math.min(...light) + 0.05) / (Math.max(...dark) + 0.05) >= 4.5;
  }),
);

// Flat, nonrecursive drawings. Repeated references cost one CSS variable
// per drawing, independent of the number of frames and target instances.
const art = Schema.Struct({
  id: identifier,
  width: range(1, 1024),
  height: range(1, 1024),
  pixel: optional(Schema.Boolean),
  stretch: optional(Schema.Boolean),
  paths: Schema.Array(vectorPath).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
const icon = Schema.Struct({ ...local, name: identifier, art: identifier });
const offset = range(-128, 128);
const pose = Schema.Struct({
  art: optional(identifier),
  x: optional(offset),
  y: optional(offset),
  rotate: optional(range(-360, 360)),
  scale: optional(range(0.1, 3)),
  opacity: optional(range(0, 1)),
});
const motion = Schema.Struct({
  seconds: range(0.25, 120),
  repeat: optional(Schema.Boolean),
  easing: optional(Schema.Literals(["linear", "ease", "steps"])),
  frames: Schema.Array(pose).check(Schema.isMinLength(2), Schema.isMaxLength(64)),
});
const layer = Schema.Struct({
  target: Schema.Literals(mounts),
  ...reactive,
  anchor: optional(anchors),
  art: identifier,
  size: range(4, 256),
  x: optional(offset),
  y: optional(offset),
  opacity: optional(range(0, 1)),
  animation: optional(motion),
  transition: optional(range(0, 3)),
});

const text = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u),
);
const short = text.check(Schema.isMaxLength(40));
const part = Schema.Union([
  Schema.Struct({ id: identifier, type: Schema.Literals(["heading", "text", "check"]), text }),
  Schema.Struct({ id: identifier, type: Schema.Literals(["time", "date"]) }),
  Schema.Struct({ id: identifier, type: Schema.Literal("activity"), idle: short, running: short }),
  Schema.Struct({
    id: identifier,
    type: Schema.Literal("art"),
    art: identifier,
    alt: optional(text),
  }),
  Schema.Struct({
    id: identifier,
    type: Schema.Literal("meter"),
    label: short,
    value: range(0, 100),
  }),
]);
const view = Schema.Struct({
  id: identifier,
  placement: Schema.Literals(["sidebar", "chat", "composer", "rail"]),
  title: optional(short),
  collapsed: optional(Schema.Boolean),
  parts: Schema.Array(part).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
});
export type PluginView = typeof view.Type;

export const Visuals = Schema.Struct({
  stylesheet: optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(49152))),
  images: optional(
    Schema.Array(
      Schema.Struct({
        id: identifier,
        webp: Schema.String.check(Schema.makeFilter(validPluginWebp)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  views: optional(Schema.Array(view).check(Schema.isMinLength(1), Schema.isMaxLength(8))),
  palettes: optional(Schema.Array(colors).check(Schema.isMinLength(1), Schema.isMaxLength(2))),
  styles: optional(Schema.Array(paintRule).check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  art: optional(Schema.Array(art).check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  icons: optional(Schema.Array(icon).check(Schema.isMinLength(1), Schema.isMaxLength(96))),
  layers: optional(Schema.Array(layer).check(Schema.isMinLength(1), Schema.isMaxLength(16))),
}).check(
  Schema.makeFilter(
    ({ palettes, styles, icons, art = [], layers = [], stylesheet, images = [], views = [] }) => {
      if (!palettes && !styles && !icons && !layers.length && !stylesheet && !views.length)
        return false;
      if (palettes?.length === 2 && palettes[0]!.scheme === palettes[1]!.scheme) return false;
      const ids = new Set([...art, ...images].map((a) => a.id));
      if (
        ids.size !== art.length + images.length ||
        new Set(views.map((v) => v.id)).size !== views.length
      )
        return false;
      for (const v of views) {
        if ((v.collapsed && !v.title) || new Set(v.parts.map((p) => p.id)).size !== v.parts.length)
          return false;
        for (const p of v.parts) {
          if (p.type === "art" && !ids.has(p.art)) return false;
          if (p.type === "activity" && v.placement === "sidebar") return false;
        }
      }
      if (stylesheet !== undefined && !parseStylesheet(stylesheet, ids, views)) return false;
      if (
        icons?.some((i) => !ids.has(i.art)) ||
        styles?.some((s) => s.pattern && !ids.has(s.pattern.art))
      )
        return false;
      let assignments = 0;
      for (const rule of styles ?? []) {
        if (rule.tokens) assignments += Object.keys(rule.tokens).length;
        if (assignments > 256) return false;
      }
      for (const rule of [...(styles ?? []), ...layers]) {
        if (
          (rule.state === "running" || rule.state === "idle" || isVisualSignal(rule.state)) &&
          (globalSurfaces.has(rule.target) ||
            ("within" in rule && rule.within && globalSurfaces.has(rule.within)))
        )
          return false;
      }
      let bytes = 0;
      for (const drawing of art) {
        for (const path of drawing.paths) bytes += path[1].length + 96;
      }
      if (bytes > 128 * 1024) return false;
      let frames = 0;
      for (const item of layers) {
        if (!ids.has(item.art)) return false;
        if (
          item.target !== "railSpace" &&
          (item.size > 64 || Math.abs(item.x ?? 0) > 32 || Math.abs(item.y ?? 0) > 32)
        )
          return false;
        for (const frame of item.animation?.frames ?? []) {
          if (++frames > 256 || (frame.art !== undefined && !ids.has(frame.art))) return false;
        }
      }
      return true;
    },
  ),
);
export type Visuals = typeof Visuals.Type;

const block = Schema.Union([
  Schema.Struct({ type: Schema.Literal("view"), id: identifier }),
  Schema.Struct({ type: Schema.Literal("heading"), text: short }),
  Schema.Struct({ type: Schema.Literal("caption"), text }),
  Schema.Struct({ type: Schema.Literal("activity"), idle: short, running: short }),
  Schema.Struct({ type: Schema.Literal("companion") }),
  Schema.Struct({
    type: Schema.Literal("frame"),
    style: Schema.Literals(["tools", "composer", "sent", "settings"]),
    title: short,
    text,
  }),
  Schema.Struct({ type: Schema.Literal("palette") }),
  Schema.Struct({
    type: Schema.Literal("meter"),
    label: short,
    value: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    adjustable: optional(Schema.Boolean),
  }),
]);
export const CardPreview = Schema.Struct({
  format: Schema.Literal(1),
  accent: optional(solid),
  cards: Schema.Array(
    Schema.Struct({
      id: identifier.check(Schema.isMaxLength(32)),
      title: short.check(Schema.isMaxLength(24)),
      surface: Schema.Literals(["rail", "chat", "panel"]),
      simulate: optional(Schema.Literals(["prompt", ...signals])),
      blocks: Schema.Array(block).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});
export type CardPreview = typeof CardPreview.Type;
// The host uses the same table to mount the corresponding art. A new
// simulation must have somewhere to display the rule it advertises.
export const previewFrameTargets = {
  tools: "toolCard",
  composer: "composer",
  sent: "sentMessage",
  settings: "settingsCard",
} as const;

export function simulationRuns(simulation: CardPreview["cards"][number]["simulate"]) {
  // Detached work can outlive the prompt. Preview that case, and keep the
  // companion asleep before connection and for settled turn outcomes.
  switch (simulation) {
    case "focus-mode":
    case "connecting":
    case "background":
    case "stopped":
    case "completed":
    case "error":
    case "quotaWarning":
      return false;
    default:
      return true;
  }
}

export function validPreview(
  preview: CardPreview,
  slots: { darkTheme?: DarkTheme; visuals?: Visuals },
) {
  if (new Set(preview.cards.map((c) => c.id)).size !== preview.cards.length) return false;
  const sheet = slots.visuals && pluginSheet(slots.visuals);
  return preview.cards.every((card) => {
    const types = card.blocks.map((b) => b.type);
    if (
      !slots.visuals &&
      !slots.darkTheme &&
      (card.surface !== "panel" ||
        !types.includes("meter") ||
        types.some((t) => t !== "meter" && t !== "heading" && t !== "caption"))
    )
      return false;
    if (
      card.blocks.some(
        (b) => b.type === "view" && !slots.visuals?.views?.some((v) => v.id === b.id),
      )
    )
      return false;
    if (types.includes("palette") && !slots.darkTheme && !slots.visuals?.palettes) return false;
    if (
      types.includes("companion") &&
      (card.surface !== "rail" ||
        types.filter((t) => t === "companion").length !== 1 ||
        (!slots.darkTheme?.railCompanion &&
          !slots.visuals?.layers?.some((l) => l.target === "railSpace")))
    )
      return false;
    const reactive =
      types.includes("activity") ||
      card.blocks.some(
        (b) =>
          b.type === "view" &&
          slots.visuals?.views?.some(
            (v) => v.id === b.id && v.parts.some((p) => p.type === "activity"),
          ),
      ) ||
      (types.includes("companion") && slots.darkTheme?.railCompanion?.running !== undefined);
    if (reactive && !card.simulate) return false;
    // Keep Play/Stop identical for existing prompt cards. A new simulation
    // must actually exercise a rule supplied by this plugin.
    const rules = [
      ...(slots.visuals?.styles ?? []),
      ...(slots.visuals?.layers ?? []),
      ...(sheet?.rules ?? []),
    ];
    if (card.simulate && card.simulate !== "prompt") {
      // The Play button is in the card header, outside the sample surface.
      // Only blocks inside the sample can satisfy a scoped rule.
      const available = new Set<VisualTarget>();
      if (card.surface !== "panel") available.add(card.surface);
      for (const block of card.blocks) {
        if (block.type === "frame") available.add(previewFrameTargets[block.style]);
        if (block.type === "companion") available.add("railSpace");
        if (block.type === "meter") {
          available.add("progress");
          if (block.adjustable) {
            available.add("slider");
            available.add("sliderThumb");
          }
        }
        if (block.type === "activity") {
          available.add("activity");
          if (simulationRuns(card.simulate)) available.add("spinner");
        }
      }
      return rules.some((rule) => {
        if (rule.state !== card.simulate) return false;
        if ("view" in rule && rule.view)
          return card.blocks.some((b) => b.type === "view" && b.id === rule.view);
        const within = "within" in rule ? rule.within : undefined;
        if (rule.target === "button" || rule.target === "primaryButton") return !within;
        return available.has(rule.target) && (!within || within === card.surface);
      });
    }
    if (
      card.simulate &&
      !reactive &&
      !rules.some((rule) => rule.state === "running" || rule.state === "idle")
    )
      return false;
    return true;
  });
}
