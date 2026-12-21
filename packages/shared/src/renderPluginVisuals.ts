import * as Schema from "effect/Schema";
import { color, paint, range, solid, luminance, palette, vectorPath } from "./renderPluginPaint.ts";
import type { DarkTheme } from "./renderPluginTheme.ts";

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

// The list is shared by the authoring contract and renderer. Only the host
// knows a target's selector, containment rules or interaction semantics.
const mounts = [
  "sentMessage",
  "composer",
  "toolCard",
  "settingsCard",
  "titleBar",
  "railSpace",
] as const;
const targets = [
  ...mounts,
  "app",
  "sidebar",
  "sidebarItem",
  "chat",
  "assistantMessage",
  "attachment",
  "code",
  "table",
  "rail",
  "task",
  "usage",
  "settings",
  "field",
  "button",
  "badge",
  "switch",
  "segment",
  "progress",
  "spinner",
  "menu",
  "dialog",
] as const;
export type VisualTarget = (typeof targets)[number];
const local = { scheme: optional(mode) };
// Additive to visualApi 1. Existing packages and stored snapshots use the same
// decoder and retain their original bytes. An author can only name a finite
// host observation, never supply a selector or inspect its underlying data.
const signals = [
  // Keyboard focus remains the existing "focus" pseudo-state. This is the
  // separate, explicit single-chat view and can coexist with turn activity.
  "focus-mode",
  "connecting",
  "responding",
  "compacting",
  "resting",
  "steering",
  "subagents",
  "background",
  "stopped",
  "approval",
  "question",
  "reasoning",
  "tool",
  "completed",
  "error",
  "quotaWarning",
] as const;
export type VisualSignal = (typeof signals)[number];
const state = Schema.Literals(["hover", "focus", "running", "idle", ...signals]);
export function isVisualSignal(value: typeof state.Type | undefined): value is VisualSignal {
  return signals.some((signal) => signal === value);
}
const reactive = { ...local, state: optional(state) };
const paintRule = Schema.Struct({
  target: Schema.Literals(targets),
  ...reactive,
  background: optional(paint),
  foreground: optional(solid),
  border: optional(color),
  radius: optional(range(0, 32)),
  glow: optional(color),
  edge: optional(
    Schema.Struct({
      side: Schema.Literals(["top", "right", "bottom", "left"]),
      size: range(1, 6),
      color,
    }),
  ),
  font: optional(Schema.Literals(["rounded", "sans", "mono", "serif", "system"])),
  pattern: optional(
    Schema.Struct({
      art: identifier,
      size: range(8, 1024),
      repeat: optional(Schema.Literals(["tile", "once", "horizontal", "vertical"])),
    }),
  ),
}).check(
  Schema.makeFilter((rule) =>
    Object.keys(rule).some((k) => k !== "target" && k !== "scheme" && k !== "state"),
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

export const Visuals = Schema.Struct({
  palettes: optional(Schema.Array(colors).check(Schema.isMinLength(1), Schema.isMaxLength(2))),
  styles: optional(Schema.Array(paintRule).check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  art: optional(Schema.Array(art).check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  icons: optional(Schema.Array(icon).check(Schema.isMinLength(1), Schema.isMaxLength(96))),
  layers: optional(Schema.Array(layer).check(Schema.isMinLength(1), Schema.isMaxLength(16))),
}).check(
  Schema.makeFilter(({ palettes, styles, icons, art = [], layers = [] }) => {
    if (!palettes && !styles && !icons && !layers.length) return false;
    if (palettes?.length === 2 && palettes[0]!.scheme === palettes[1]!.scheme) return false;
    const ids = new Set(art.map((a) => a.id));
    if (ids.size !== art.length) return false;
    if (
      icons?.some((i) => !ids.has(i.art)) ||
      styles?.some((s) => s.pattern && !ids.has(s.pattern.art))
    )
      return false;
    for (const rule of [...(styles ?? []), ...layers]) {
      if (
        (rule.state === "running" || rule.state === "idle" || isVisualSignal(rule.state)) &&
        ["app", "sidebar", "sidebarItem", "settings", "settingsCard", "menu", "dialog"].includes(
          rule.target,
        )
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
  }),
);
export type Visuals = typeof Visuals.Type;

const text = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.isPattern(/^[^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u),
);
const short = text.check(Schema.isMaxLength(40));
const block = Schema.Union([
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
      (types.includes("companion") && slots.darkTheme?.railCompanion?.running !== undefined);
    if (reactive && !card.simulate) return false;
    // Keep Play/Stop identical for existing prompt cards. A new simulation
    // must actually exercise a rule supplied by this plugin.
    const rules = [...(slots.visuals?.styles ?? []), ...(slots.visuals?.layers ?? [])];
    if (card.simulate && card.simulate !== "prompt") {
      const available = new Set<VisualTarget>(["button"]);
      if (card.surface !== "panel") available.add(card.surface);
      for (const block of card.blocks) {
        if (block.type === "frame") available.add(previewFrameTargets[block.style]);
        if (block.type === "companion") available.add("railSpace");
        if (block.type === "meter") available.add("progress");
        if (block.type === "activity" && simulationRuns(card.simulate)) available.add("spinner");
      }
      return rules.some((rule) => rule.state === card.simulate && available.has(rule.target));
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
