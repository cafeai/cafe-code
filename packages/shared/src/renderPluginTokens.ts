import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { color, paint, range, solid } from "./renderPluginPaint.ts";

// These public keys mirror semantic roles in index.css. Keep host implementation
// variables (layout, URLs, motion and native window geometry) out of this list.
const opaque = Schema.optionalKey(solid);
const tint = Schema.optionalKey(color);
const opaqueRoles = {
  "chart-1": opaque,
  "chart-2": opaque,
  "chart-3": opaque,
  "chart-4": opaque,
  "chart-5": opaque,
  "chart-6": opaque,

  background: opaque,
  "app-chrome-background": opaque,
  sunken: opaque,
  card: opaque,
  raised: opaque,
  popover: opaque,
  foreground: opaque,
  "chat-foreground": opaque,
  "card-foreground": opaque,
  "popover-foreground": opaque,
  "muted-foreground": opaque,
  "subtle-foreground": opaque,
  "disabled-foreground": opaque,
  primary: opaque,
  "primary-foreground": opaque,
  "secondary-foreground": opaque,
  "accent-foreground": opaque,
  ring: opaque,
  "cafe-sidebar-surface": opaque,
  "cafe-sidebar-accent": opaque,
  info: opaque,
  "info-foreground": opaque,
  success: opaque,
  "success-foreground": opaque,
  warning: opaque,
  "warning-foreground": opaque,
  "status-running": opaque,
  "status-attention": opaque,
  "status-attention-foreground": opaque,
  "status-done": opaque,
  "status-done-foreground": opaque,
  "status-error": opaque,
  "status-error-foreground": opaque,
  "status-idle": opaque,
};
const colorRoles = {
  ...opaqueRoles,
  secondary: tint,
  muted: tint,
  accent: tint,
  input: tint,
  border: tint,
  "border-subtle": tint,
  "border-strong": tint,
  "sidebar-accent-surface": tint,
};

export const themeProperties = new Set(
  [...Object.keys(colorRoles), "font-sans", "font-mono", "radius"].map((role) => "--" + role),
);

// Only paint can reference a role. Token definitions are literals, so there
// are no aliases to expand, cycles to resolve or cross-plugin dependencies.
const reference = Schema.Struct({ token: Schema.Literals(Struct.keys(colorRoles)) });
export const stylePaint = Schema.Union([paint, reference]);
export const styleColor = Schema.Union([color, reference]);
export const styleForeground = Schema.Union([
  solid,
  Schema.Struct({ token: Schema.Literals(Struct.keys(opaqueRoles)) }),
]);
export const fontPreset = Schema.Literals(["rounded", "sans", "mono", "serif", "system"]);
const localFont = Schema.Union([
  fontPreset,
  Schema.Struct({
    // Quoted by the renderer. One local family, never a URL, escape or CSS list.
    family: Schema.String.check(Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u)),
    fallback: fontPreset,
  }),
]);

export const themeTokens = Schema.Struct({
  ...colorRoles,
  "font-sans": Schema.optionalKey(localFont),
  "font-mono": Schema.optionalKey(localFont),
  radius: Schema.optionalKey(range(0, 32)),
}).check(Schema.makeFilter((tokens) => Object.keys(tokens).length > 0));
