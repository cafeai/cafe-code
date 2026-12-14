import { isVisualSignal, type Visuals, type VisualTarget } from "@cafecode/shared/renderPlugins";
import { fonts, vectorImage, drawPath, paint } from "./paint";
import paletteCss from "./palette.css?inline";

// Public names are independent of Cafe's markup. Plugins supply neither
// selectors nor declarations. The CSS namespace comes from the host.
const targets = {
  app: "",
  sidebar: ":is(.cafe-thread-sidebar [data-slot=sidebar-inner],.cafe-sidebar-surface)",
  sidebarItem: "[data-slot=sidebar-menu-sub-button]",
  chat: "[data-chat-column]",
  titleBar: "[data-chat-view-header]",
  sentMessage: "[data-user-message]",
  attachment: "[data-user-message-image]",
  assistantMessage: "[data-chat-copy-region=assistant]",
  toolCard: ":is([data-work-log],[data-historical-work-log-row],[data-subagent-turn-group])",
  composer: "[data-chat-composer-mobile-collapsed]",
  code: ".chat-markdown pre",
  table: ".chat-markdown table",
  rail: "[data-session-rail]",
  railSpace: "[data-rail-companion]",
  task: "[data-task-status]",
  usage: "[data-session-rail-usage]",
  settings: "[data-slot=settings-page]",
  settingsCard: "[data-slot=settings-card]",
  field:
    ":is([data-slot=input-control],[data-slot=textarea-control],[data-slot=input-group],[data-slot=select-trigger])",
  button: "[data-button-variant]:not([data-button-variant^=destructive])",
  badge: "[data-slot=badge]",
  switch: "[data-slot=switch]",
  segment: "[data-slot=segmented-control-indicator]",
  progress: "[data-progress-fill]",
  spinner:
    ":is([data-slot=spinner],[data-slot=thread-status-dot][data-spinning=true]:not([data-clock]))",
  menu: ":is([data-slot=menu-popup],[data-slot=select-popup])",
  dialog: "[data-slot=dialog-popup]",
} satisfies Record<VisualTarget, string>;

type Rule = NonNullable<Visuals["styles"]>[number];
type Layer = NonNullable<Visuals["layers"]>[number];
type Drawing = NonNullable<Visuals["art"]>[number];
type Scope = "app" | "preview";

function svg(drawing: Drawing) {
  return vectorImage(
    drawing.paths.map(drawPath).join(""),
    drawing.width,
    drawing.height,
    drawing.pixel === true,
  );
}

function root(scope: Scope, scheme?: Rule["scheme"]) {
  // Keep both-mode rules at the same specificity as single-mode ones.
  const mode =
    scheme === "light" ? ":not(.dark)" : scheme === "dark" ? ".dark" : ":is(.dark,:not(.dark))";
  if (scope === "app") return ":root" + mode;
  if (!scheme) return ":root [data-visual-preview]";
  // A single-mode theme gets its own mode in the import preview, even
  // when the user is currently browsing in the opposite one.
  return (
    ":is([data-visual-preview][data-visual-scheme=" +
    scheme +
    "],:root" +
    mode +
    " [data-visual-preview]:not([data-visual-scheme]))"
  );
}

// Keep the existing running/idle attribute intact. Other states can overlap,
// e.g. an approval during a tool call. Claude's allowance subscription belongs
// to the visible meter, so scope its warning to the enclosing view.
function activitySelector(scope: Scope, state: Rule["state"]) {
  if (state === "running" || state === "idle")
    return `[data-visual-running="${state === "running"}"]`;
  if (!isVisualSignal(state)) return "";
  const signal = `[data-visual-state~="${state}"]`;
  return scope === "app" && state === "quotaWarning"
    ? `:is(${signal},[data-visual-running]:where(:has([data-visual-quota-warning])))`
    : signal;
}

function selector(scope: Scope, name: string, scheme?: Rule["scheme"], state?: Rule["state"]) {
  const base = root(scope, scheme);
  if (scope === "preview") {
    if (name === targets.chat) name = "[data-visual-sample=chat]";
    if (name === targets.rail) name = "[data-visual-sample=rail]";
    if (name === targets.settings) name = "[data-visual-sample=panel]";
  }
  const control = state === "hover" ? ":hover" : state === "focus" ? ":focus-within" : "";
  const activity = activitySelector(scope, state);
  // A plan may finish individual steps while the root turn is still busy.
  // Never mark the other steps complete when the overall turn finishes.
  if (scope === "app" && name === targets.task && state === "completed")
    return (
      base +
      ' [data-composer-task-progress-step][data-task-status="completed"]:not(:where([data-visual-preview] *))'
    );
  if (scope === "app" && name === targets.rail && activity) return base + " " + name + activity;
  const exclude = scope === "app" && name ? ":not(:where([data-visual-preview] *))" : "";
  return `${base}${name ? " " : ""}${activity ? activity + " " : ""}${name}${control}${exclude}`;
}

const repeats = { tile: "repeat", once: "no-repeat", horizontal: "repeat-x", vertical: "repeat-y" };
const sides = { left: [1, 0], right: [-1, 0], top: [0, 1], bottom: [0, -1] };
function style(rule: Rule, ref: (id: string) => string) {
  const css: string[] = [];
  const shadows: string[] = [];
  if (rule.edge) {
    const { size, side, color } = rule.edge;
    const offset = sides[side].map((v) => v * size + "px").join(" ");
    shadows.push(`inset ${offset} ${color}`);
  }
  if (rule.glow) shadows.push(`0 0 14px ${rule.glow}`);
  if (shadows.length) css.push(`box-shadow:${shadows.join(",")}`);
  if (rule.foreground) css.push(`color:${rule.foreground}`);
  if (rule.radius !== undefined) css.push(`border-radius:${rule.radius}px`);
  if (rule.border) css.push(`border-color:${rule.border}`);
  if (rule.font) css.push(`font-family:${fonts[rule.font]}`);
  if (rule.target === "app") {
    if (rule.font) css.push("--font-sans:" + fonts[rule.font]);
    if (rule.foreground)
      css.push("--foreground:" + rule.foreground, "--chat-foreground:" + rule.foreground);
    if (typeof rule.background === "string") css.push("--background:" + rule.background);
  }
  const pattern = rule.pattern;
  if (pattern || rule.background) {
    const texture = pattern
      ? `${ref(pattern.art)} center / ${pattern.size}px auto ${repeats[pattern.repeat ?? "tile"]}`
      : "";
    css.push(
      "background:" +
        [texture, rule.background && paint(rule.background)].filter(Boolean).join(","),
    );
  }
  return css.join(";");
}

function decoration(scope: Scope, layer: Layer, name: string, ref: (id: string) => string) {
  const { anchor = "center", state, animation, scheme } = layer;
  const x = anchor.includes("left") ? 0 : anchor.includes("right") ? 100 : 50;
  const y = anchor.includes("top") ? 0 : anchor.includes("bottom") ? 100 : 50;
  const host = targets[layer.target];
  const path = ` > [data-visual-stack] > .${name}`;
  const outer = selector(scope, host, scheme) + path;
  const active = selector(scope, host, scheme, state) + path;
  const duration = layer.transition ?? 0;
  const rules = [
    `${outer}{display:block;left:calc(${x}% + ${layer.x ?? 0}px);top:calc(${y}% + ${layer.y ?? 0}px);width:${layer.size}px;height:${layer.size}px;opacity:0}`,
    `${active}{opacity:${layer.opacity ?? 1}}`,
    `${outer}>span{background-image:${ref(layer.art)}}`,
  ];
  if (animation || duration) {
    rules.push("@media (prefers-reduced-motion:no-preference){");
    if (duration) rules.push(`${outer}{transition:opacity ${duration}s ease}`);
    if (animation) {
      const { frames, repeat = true, easing = "ease", seconds } = animation;
      const sequence = repeat ? [...frames, frames[0]!] : frames;
      const changesArt = frames.some((f) => f.art);
      const points = sequence.map((frame, i) => {
        const image = changesArt ? `background-image:${ref(frame.art ?? layer.art)};` : "";
        return `${(100 * i) / (sequence.length - 1)}%{${image}opacity:${frame.opacity ?? 1};transform:translate(${frame.x ?? 0}px,${frame.y ?? 0}px) rotate(${frame.rotate ?? 0}deg) scale(${frame.scale ?? 1})}`;
      });
      const timing =
        easing === "steps" ? "steps(1,end)" : easing === "ease" ? "ease-in-out" : "linear";
      rules.push(
        `@keyframes ${name}{${points.join("")}}${active}>span{animation:${name} ${seconds}s ${timing} ${repeat ? "infinite" : "1 forwards"} var(--cafe-plugin-play-state,running)}`,
      );
    }
    rules.push("}");
  }
  return rules.join("\n");
}

export function compileVisuals(visuals: Visuals, scope: Scope, index: number) {
  const prefix = `cafe-visual-${scope}-${index}`;
  const variable = (id: string) => `--${prefix}-art-${id}`;
  const ref = (id: string) => `var(${variable(id)})`;
  const rules = ["@media (forced-colors:none){"];
  for (const { scheme, colors } of visuals.palettes ?? []) {
    const base = root(scope, scheme);
    const tokens = Object.entries(colors).map(([key, value]) => `--theme-${key}:${value};`);
    if (!colors.sidebar) tokens.push(`--theme-sidebar:${colors.panel};`);
    rules.push(`${base}{${tokens.join("")}}`, paletteCss.replace(":root.dark", base));
  }
  if (visuals.art)
    rules.push(
      `${root(scope)}{${visuals.art.map((d) => `${variable(d.id)}:${svg(d)};`).join("")}}`,
    );
  for (const rule of visuals.styles ?? []) {
    const target = selector(scope, targets[rule.target], rule.scheme, rule.state);
    rules.push(`${target}{${style(rule, ref)}}`);
    if (rule.target === "titleBar" && (rule.background || rule.pattern)) {
      rules.push(target + " .desk-group-bar{background-color:transparent}");
    }
    if (
      rule.radius !== undefined &&
      (rule.target === "settingsCard" || rule.target === "button" || rule.target === "field")
    )
      rules.push(`${target}::before{border-radius:inherit}`);
  }
  for (const icon of visuals.icons ?? []) {
    const target = selector(scope, "svg.lucide.lucide-" + icon.name, icon.scheme);
    rules.push(
      `${target}{mask:${ref(icon.art)} center / contain no-repeat;background-color:currentColor;stroke:none;fill:none}`,
    );
  }
  // Virtualized rows clip to their measured box. Reserve the overhang only
  // in modes that actually contribute a decoration, with no extra scroll width.
  if (scope === "app") {
    const spacing = new Set<string>();
    for (const layer of visuals.layers ?? []) {
      if (layer.target === "sentMessage")
        spacing.add(
          root(scope, layer.scheme) +
            " [data-message-role=user]{padding-block-start:12px;padding-inline-end:12px}",
        );
      if (layer.target === "toolCard")
        spacing.add(
          root(scope, layer.scheme) +
            " :is([data-timeline-row-kind=work],[data-timeline-row-kind=historical-work]){padding:12px 12px 1rem}",
        );
    }
    rules.push(...spacing);
  }
  visuals.layers?.forEach((layer, i) =>
    rules.push(decoration(scope, layer, `${prefix}-${i}`, ref)),
  );
  rules.push("}");
  const signals = [...(visuals.styles ?? []), ...(visuals.layers ?? [])]
    .map((rule) => rule.state)
    .filter(isVisualSignal);
  return { css: rules.join("\n"), prefix, signals };
}
