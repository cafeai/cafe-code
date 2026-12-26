import {
  pluginSheet,
  type SheetRule,
  isVisualSignal,
  type Visuals,
  type VisualTarget,
} from "@cafecode/shared/renderPlugins";
import { fonts, vectorImage, drawPath, paint } from "./paint";
import paletteCss from "./palette.css?inline";

// Public parts are independent of Cafe markup. Only the host constructs DOM selectors.
const targets = {
  app: "",
  sidebar: ":is(.cafe-thread-sidebar [data-slot=sidebar-inner],.cafe-sidebar-surface)",
  sidebarContent: "[data-slot=sidebar-content]",
  sidebarHeader: "[data-slot=sidebar-header]",
  sidebarFooter: "[data-slot=sidebar-footer]",
  sidebarGroup: "[data-slot=sidebar-menu-button]",
  sidebarItem: "[data-slot=sidebar-menu-sub-button]",
  deskTab: "[data-desk-tab-key]",
  chat: "[data-chat-column]",
  messages: "[data-chat-messages]",
  composerDock: "[data-composer-dock]",
  timeline: "[data-timeline-root]",
  activity: "[data-composer-activity-status]",
  titleBar: "[data-chat-view-header]",
  sentMessage: "[data-user-message]",
  attachment: "[data-user-message-image]",
  assistantMessage: "[data-chat-copy-region=assistant]",
  toolCard: ":is([data-work-log],[data-historical-work-log-row],[data-subagent-turn-group])",
  composer: "[data-chat-composer-mobile-collapsed]",
  code: ".chat-markdown pre",
  inlineCode: ".chat-markdown :not(pre) > code",
  heading: ".chat-markdown :is(h1,h2,h3,h4,h5,h6)",
  link: ".chat-markdown a",
  blockquote: ".chat-markdown blockquote",
  table: ".chat-markdown table",
  tableHeader: ".chat-markdown th",
  filePreview: "[data-chat-file-preview]",
  rail: "[data-session-rail]",
  railSpace: "[data-rail-companion]",
  task: "[data-task-status]",
  usage: "[data-session-rail-usage]",
  settings: "[data-slot=settings-page]",
  settingsCard: "[data-slot=settings-card]",
  settingsNavIndicator: "[data-slot=settings-nav-indicator]",
  field:
    ":is([data-slot=input-control],[data-slot=textarea-control],[data-slot=input-group],[data-slot=select-trigger])",
  button: "[data-button-variant]:not(:where([data-button-variant^=destructive]))",
  primaryButton: "[data-button-variant=default]",
  outlineButton: "[data-button-variant=outline]",
  ghostButton: "[data-button-variant=ghost]",
  badge: "[data-slot=badge]",
  switch: "[data-slot=switch]",
  switchThumb: "[data-slot=switch-thumb]",
  checkbox: "[data-slot=checkbox]",
  radio: "[data-slot=radio]",
  toggle: "[data-slot=toggle]",
  keycap: "[data-slot=kbd]",
  slider: "[data-slot=slider]",
  sliderThumb: "[data-slot=slider-thumb]",
  scrollThumb: "[data-slot=scroll-area-thumb]",
  segment: "[data-slot=segmented-control-indicator]",
  progress: "[data-progress-fill]",
  spinner:
    ":is([data-slot=spinner],[data-slot=thread-status-dot][data-spinning=true]:not([data-clock]))",
  menu: ":is([data-slot=menu-popup],[data-slot=select-popup])",
  menuItem:
    ":is([data-slot=menu-item],[data-slot=menu-checkbox-item],[data-slot=menu-radio-item],[data-slot=select-item]):not([data-variant=destructive])",
  dialog: "[data-slot=dialog-popup]",
  drawer: ":is([data-slot=drawer-popup],[data-slot=sheet-popup])",
  commandPalette: "[data-slot=command-dialog-popup]",
  commandItem: "[data-slot=command-item]",
  popover: "[data-slot=popover-popup]",
  tooltip: "[data-slot=tooltip-popup]",
  toast: "[data-slot=toast-popup]",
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
    drawing.stretch,
  );
}

function root(scope: Scope, scheme?: Rule["scheme"]) {
  // Keep both-mode rules at the same specificity as single-mode ones.
  const mode =
    scheme === "light" ? ":not(.dark)" : scheme === "dark" ? ".dark" : ":is(.dark,:not(.dark))";
  if (scope === "app") return ":root" + mode;
  const preview = ":root [data-visual-preview]";
  if (!scheme) return preview;
  // A single-mode theme gets its own mode in the import preview, even
  // when the user is currently browsing in the opposite one.
  return `${preview}:where([data-visual-scheme=${scheme}],:root${mode} [data-visual-preview]:not([data-visual-scheme]))`;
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

const controls = {
  hover: ":hover",
  focus: ":focus-within",
  selected:
    ':is([aria-selected="true"],[data-selected="true"],[data-selected=""],[data-active="true"])',
  pressed: ':is(:active,[aria-pressed="true"],[data-pressed])',
  checked: ':is(:checked,[aria-checked="true"],[data-checked])',
  disabled: ':is(:disabled,[aria-disabled="true"],[data-disabled])',
  highlighted: "[data-highlighted]",
};

function surface(scope: Scope, name: string) {
  if (scope === "preview") {
    if (name === targets.chat) return "[data-visual-sample=chat]";
    if (name === targets.rail) return "[data-visual-sample=rail]";
    if (name === targets.settings) return "[data-visual-sample=panel]";
  }
  return name;
}

function selector(
  scope: Scope,
  name: string,
  { scheme, state, within }: Pick<Rule, "scheme" | "state" | "within">,
) {
  const base = root(scope, scheme);
  const parent = within ? surface(scope, targets[within]) : "";
  const target = surface(scope, name);
  const control =
    !state || state === "running" || state === "idle" || isVisualSignal(state)
      ? ""
      : controls[state];
  const activity = activitySelector(scope, state);
  // A plan may finish individual steps while the root turn is still busy.
  // Never mark the other steps complete when the overall turn finishes.
  if (scope === "app" && name === targets.task && state === "completed")
    return (
      base +
      (parent ? " " + parent : "") +
      ' [data-composer-task-progress-step][data-task-status="completed"]:not(:where([data-visual-preview] *))'
    );
  const exclude = scope === "app" && name ? ":not(:where([data-visual-preview] *))" : "";
  // The detached rail owns its signal. Other surfaces live under a pane
  // (or a simulated preview card) that owns it.
  const path = parent ? [parent, target] : [target];
  if (activity) {
    if (scope === "app" && path[0] === targets.rail) path[0] += activity;
    else path.unshift(activity);
  }
  return [base, ...path].filter(Boolean).join(" ") + control + exclude;
}

const repeats = { tile: "repeat", once: "no-repeat", horizontal: "repeat-x", vertical: "repeat-y" };
const sides = { left: [1, 0], right: [-1, 0], top: [0, 1], bottom: [0, -1] };
type Tokens = NonNullable<Rule["tokens"]>;
function localFont(face: NonNullable<Tokens["font-sans"]>) {
  return typeof face === "string" ? fonts[face] : `"${face.family}",${fonts[face.fallback]}`;
}

function tokenDeclarations(tokens: Tokens) {
  const { "font-sans": ui, "font-mono": code, radius, ...colors } = tokens;
  const css = Object.entries(colors).map(([role, value]) => {
    // Accent preferences live inline on <html>. Match palette.css and
    // restore them on unmount without mutating the saved or inline values.
    const priority = role === "primary" || role === "ring" || role === "cafe-sidebar-accent";
    return `--${role}:${value}${priority ? " !important" : ""}`;
  });
  if (ui) css.push(`--font-sans:${localFont(ui)}`, "font-family:var(--font-sans)");
  if (code) css.push(`--font-mono:${localFont(code)}`);
  if (radius !== undefined) css.push(`--radius:${radius / 16}rem`);
  return css;
}

function resolvePaint(value: NonNullable<Rule["background"]>) {
  return typeof value === "object" && "token" in value ? `var(--${value.token})` : paint(value);
}

function style(rule: Rule, ref: (id: string) => string) {
  const css = rule.tokens ? tokenDeclarations(rule.tokens) : [];
  const shadows: string[] = [];
  if (rule.edge) {
    const { size, side, color } = rule.edge;
    const offset = sides[side].map((v) => v * size + "px").join(" ");
    shadows.push(`inset ${offset} ${resolvePaint(color)}`);
  }
  if (rule.glow) shadows.push(`0 0 14px ${resolvePaint(rule.glow)}`);
  if (shadows.length) css.push(`box-shadow:${shadows.join(",")}`);
  if (rule.foreground) css.push(`color:${resolvePaint(rule.foreground)}`);
  if (rule.radius !== undefined) css.push(`border-radius:${rule.radius}px`);
  if (rule.border) css.push(`border-color:${resolvePaint(rule.border)}`);
  if (rule.font) css.push(`font-family:${fonts[rule.font]}`);
  if (rule.target === "app") {
    if (rule.font) css.push("--font-sans:" + fonts[rule.font]);
    if (typeof rule.foreground === "string")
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
        [texture, rule.background && resolvePaint(rule.background)].filter(Boolean).join(","),
    );
  }
  return css.join(";");
}

function decoration(scope: Scope, layer: Layer, name: string, ref: (id: string) => string) {
  const { anchor = "center", animation, state: _state, ...base } = layer;
  const x = anchor.includes("left") ? 0 : anchor.includes("right") ? 100 : 50;
  const y = anchor.includes("top") ? 0 : anchor.includes("bottom") ? 100 : 50;
  const host = targets[layer.target];
  const path = ` > [data-visual-stack] > .${name}`;
  const outer = selector(scope, host, base) + path;
  const active = selector(scope, host, layer) + path;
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

function compileSheet(
  sheet: NonNullable<ReturnType<typeof pluginSheet>>,
  scope: Scope,
  prefix: string,
  ref: (id: string) => string,
) {
  const result: string[] = [];
  const motionName = (name: string) => prefix + "-motion-" + name;
  function declarations(entries: SheetRule["declarations"], frames = false) {
    return entries
      .map(([key, value]) => {
        const property = key.startsWith("--local-") ? "--" + prefix + key.slice(1) : key;
        let resolved = value
          .replace(/\bart\(([a-z0-9-]+)\)/g, (_, id: string) => ref(id))
          .replace(/\bvar\( *--local-/g, "var(--" + prefix + "-local-");
        if (key === "animation" && value !== "none")
          resolved =
            resolved.replace(/^[a-z][a-z0-9-]*/, motionName) +
            " var(--cafe-plugin-play-state,running)";
        const important = !frames && ["--primary", "--ring", "--cafe-sidebar-accent"].includes(key);
        return property + ":" + resolved + (important ? " !important" : "");
      })
      .join(";");
  }
  for (const animation of sheet.animations) {
    const frames = animation.frames
      .map((f) => f.points + "{" + declarations(f.declarations, true) + "}")
      .join("");
    result.push("@keyframes " + motionName(animation.name) + "{" + frames + "}");
  }
  for (const rule of sheet.rules) {
    const name = rule.view
      ? '[data-plugin-view="' +
        prefix +
        "-" +
        rule.view +
        '"]' +
        (rule.part ? ' [data-view-part="' + rule.part + '"]' : "")
      : targets[rule.target];
    // A named check part wraps its native input to preserve label hit testing.
    const host =
      rule.part && rule.state === "checked"
        ? selector(scope, name, rule.scheme ? { scheme: rule.scheme } : {}) +
          ":has(> label > input:checked)"
        : selector(scope, name, rule);
    const target = host + (rule.pseudo ? "::" + rule.pseudo : "");
    const base = rule.declarations.filter(([key]) => key !== "animation" && key !== "transition");
    const motion = rule.declarations.filter(([key]) => key === "animation" || key === "transition");
    if (rule.media) result.push("@media (" + rule.media + "){");
    if (rule.pseudo) result.push(target + '{content:"";pointer-events:none;position:absolute}');
    if (base.length) result.push(target + "{" + declarations(base) + "}");
    if (
      rule.target === "titleBar" &&
      base.some(([key]) => key.startsWith("background")) &&
      !rule.pseudo
    )
      result.push(host + " .desk-group-bar{background-color:transparent}");
    if (motion.length)
      result.push(
        "@media (prefers-reduced-motion:no-preference){" +
          target +
          "{" +
          declarations(motion) +
          "}}",
      );
    if (rule.media) result.push("}");
  }
  return result;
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
  for (const image of visuals.images ?? []) {
    rules.push(
      root(scope) + "{" + variable(image.id) + ':url("data:image/webp;base64,' + image.webp + '")}',
    );
  }
  for (const rule of visuals.styles ?? []) {
    const target = selector(scope, targets[rule.target], rule);
    rules.push(`${target}{${style(rule, ref)}}`);
    if (rule.target === "titleBar" && (rule.background || rule.pattern)) {
      rules.push(target + " .desk-group-bar{background-color:transparent}");
    }
    if (
      rule.radius !== undefined &&
      (rule.target === "settingsCard" ||
        rule.target === "button" ||
        rule.target === "field" ||
        rule.target === "primaryButton" ||
        rule.target === "outlineButton" ||
        rule.target === "ghostButton")
    )
      rules.push(`${target}::before{border-radius:inherit}`);
  }
  for (const icon of visuals.icons ?? []) {
    const target = selector(scope, "svg.lucide.lucide-" + icon.name, icon);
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
  const sheet = pluginSheet(visuals);
  if (sheet) rules.push(...compileSheet(sheet, scope, prefix, ref));
  rules.push("}");
  const signals = [...(visuals.styles ?? []), ...(visuals.layers ?? []), ...(sheet?.rules ?? [])]
    .map((rule) => rule.state)
    .filter(isVisualSignal);
  return { css: rules.join("\n"), prefix, signals, sheet };
}
