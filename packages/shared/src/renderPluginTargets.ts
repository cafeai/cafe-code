import * as Schema from "effect/Schema";

// The list is shared by the authoring contract and renderer. Only the host
// knows a target's selector, containment rules or interaction semantics.
export const mounts = [
  "sentMessage",
  "composer",
  "toolCard",
  "settingsCard",
  "titleBar",
  "railSpace",
] as const;
// These surfaces have no enclosing chat. Reject activity rules which could
// otherwise appear to react to a different pane, or never match at all.
const globalTargets = [
  "app",
  "sidebar",
  "sidebarContent",
  "sidebarHeader",
  "sidebarFooter",
  "sidebarGroup",
  "sidebarItem",
  "deskTab",
  "settings",
  "settingsNavIndicator",
  "menu",
  "menuItem",
  "dialog",
  "drawer",
  "commandPalette",
  "commandItem",
  "popover",
  "tooltip",
  "toast",
] as const;
export const targets = [
  ...mounts,
  ...globalTargets,
  "chat",
  "messages",
  "composerDock",
  "timeline",
  "activity",
  "assistantMessage",
  "attachment",
  "code",
  "inlineCode",
  "heading",
  "link",
  "blockquote",
  "table",
  "tableHeader",
  "filePreview",
  "rail",
  "task",
  "usage",
  "field",
  "button",
  "primaryButton",
  "outlineButton",
  "ghostButton",
  "badge",
  "switch",
  "switchThumb",
  "checkbox",
  "radio",
  "toggle",
  "keycap",
  "slider",
  "sliderThumb",
  "scrollThumb",
  "segment",
  "progress",
  "spinner",
] as const;
export type VisualTarget = (typeof targets)[number];
export const containers = [
  "sidebar",
  "titleBar",
  "chat",
  "timeline",
  "sentMessage",
  "assistantMessage",
  "toolCard",
  "composer",
  "filePreview",
  "rail",
  "settings",
  "settingsCard",
  "menu",
  "dialog",
  "popover",
  "drawer",
  "commandPalette",
] as const satisfies readonly VisualTarget[];
export const globalSurfaces = new Set<VisualTarget>([...globalTargets, "settingsCard"]);

// Additive to visualApi 1. Existing packages and stored snapshots use the same
// decoder and retain their original bytes. An author can only name a finite
// host observation, never supply a selector or inspect its underlying data.
export const signals = [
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
export const state = Schema.Literals([
  "hover",
  "focus",
  "selected",
  "checked",
  "pressed",
  "disabled",
  "highlighted",
  "running",
  "idle",
  ...signals,
]);
export function isVisualSignal(value: typeof state.Type | undefined): value is VisualSignal {
  return signals.some((signal) => signal === value);
}
