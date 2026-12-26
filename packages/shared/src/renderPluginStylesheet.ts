import * as Schema from "effect/Schema";
import {
  containers,
  globalSurfaces,
  isVisualSignal,
  state,
  targets,
  type VisualTarget,
} from "./renderPluginTargets.ts";
import { themeProperties } from "./renderPluginTokens.ts";
import type { PluginView, Visuals } from "./renderPluginVisuals.ts";

export const syntaxScopes = {
  comment: "comment",
  string: "string",
  number: "constant.numeric",
  constant: "constant",
  namespace: "entity.name.namespace",
  keyword: "keyword",
  variable: "variable",
  punctuation: "punctuation",
  parameter: "variable.parameter",
  function: "entity.name.function",
  type: "entity.name.type",
  operator: "keyword.operator.assignment",
  decorator: "meta.decorator",
  special: "markup.deleted.diff",
  attribute: "entity.other.attribute-name",
  regexp: "string.regexp",
  escape: "constant.character.escape",
} as const;
export interface PluginLayout {
  sidebar?: "left" | "right";
  composer?: "top" | "bottom";
  rail?: "left" | "right";
}
type Scheme = "dark" | "light";
type Declarations = readonly (readonly [string, string])[];
interface Condition {
  scheme?: Scheme;
  media?: string;
}
interface Selector {
  target: VisualTarget;
  within?: (typeof containers)[number];
  state?: typeof state.Type;
  pseudo?: "before" | "after";
  view?: string;
  part?: string;
}
export interface SheetRule extends Selector, Condition {
  declarations: Declarations;
}
interface Keyframes {
  name: string;
  frames: { points: string; declarations: Declarations }[];
}
export interface Sheet {
  layout: PluginLayout;
  rules: SheetRule[];
  animations: Keyframes[];
  atrium: Partial<Record<Scheme, string>>;
}
const isState = Schema.is(state);
const names = /^[a-z][a-z0-9-]{0,47}$/;
const properties = new Set(
  (
    "color background background-color background-image background-position background-size background-repeat background-origin background-clip background-blend-mode " +
    "mask mask-image mask-size mask-position mask-repeat mix-blend-mode box-shadow text-shadow opacity filter backdrop-filter " +
    "border border-top border-bottom border-left border-right border-color border-width border-style border-radius border-inline border-block border-inline-start border-inline-end " +
    "outline outline-offset outline-color outline-width outline-style " +
    "font font-family font-size font-weight font-style font-variant-numeric line-height letter-spacing text-align text-decoration text-transform text-wrap white-space word-spacing overflow-wrap " +
    "display position overflow overflow-x overflow-y isolation box-sizing aspect-ratio object-fit object-position " +
    "width height min-width min-height max-width max-height inline-size block-size max-inline-size min-inline-size max-block-size min-block-size " +
    "align-content justify-content align-items justify-items align-self justify-self place-items place-content place-self " +
    "gap row-gap column-gap flex flex-grow flex-shrink flex-wrap flex-direction flex-basis order " +
    "grid grid-template-columns grid-template-rows grid-auto-flow grid-column grid-row " +
    "transform transform-origin translate rotate scale transition animation clip-path image-rendering " +
    "top right bottom left inset inset-inline inset-block z-index fill stroke stroke-width"
  ).split(" "),
);
for (const prefix of ["margin", "padding"]) {
  for (const suffix of [
    "",
    "-top",
    "-bottom",
    "-left",
    "-right",
    "-inline",
    "-block",
    "-inline-start",
    "-inline-end",
    "-block-start",
    "-block-end",
  ])
    properties.add(prefix + suffix);
}
const functions = new Set(
  (
    "rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix min max clamp calc " +
    "linear-gradient repeating-linear-gradient radial-gradient repeating-radial-gradient conic-gradient repeating-conic-gradient " +
    "translate translateX translateY translate3d scale scaleX scaleY rotate skew skewX skewY matrix " +
    "blur brightness contrast drop-shadow grayscale hue-rotate invert opacity saturate sepia " +
    "steps cubic-bezier fit-content minmax repeat inset circle ellipse polygon"
  ).split(" "),
);
const variable = /^--local-[a-z][a-z0-9-]{0,47}$/;
function knownVariable(name: string) {
  return themeProperties.has(name) || variable.test(name) || /^--syntax-(?:[a-z]+)$/.test(name);
}

// CSS-like, deliberately small grammar. No arbitrary host selectors, escapes,
// URLs, strings containing syntax, or unknown functions. Validate the complete
// value before substitution, including balanced parentheses and all references.
function validValue(value: string, art: ReadonlySet<string>) {
  if (
    !value ||
    value.length > 512 ||
    !/^[A-Za-z0-9_.,%+\-/#() *'"]+$/.test(value) ||
    value.includes("/*") ||
    value.includes("*/")
  )
    return false;
  const bare = value.replace(/"[\w .-]{1,80}"|'[\w .-]{1,80}'/g, "family");
  if (/['"]/.test(bare)) return false;
  let depth = 0;
  for (const match of bare.matchAll(/([a-zA-Z0-9_-]*)\(|\)/g)) {
    if (match[0] === ")") {
      if (--depth < 0) return false;
      continue;
    }
    if (++depth > 8) return false;
    const fn = match[1]!;
    const rest = bare.slice(match.index + match[0].length);
    if (fn === "art") {
      const id = /^([a-z][a-z0-9-]*)\)/.exec(rest)?.[1];
      if (!id || !art.has(id)) return false;
    } else if (fn === "var") {
      const role = /^ *(--[\w-]+) *(?:,|\))/.exec(rest)?.[1];
      if (!role || !knownVariable(role)) return false;
    } else if (!functions.has(fn)) return false;
  }
  return depth === 0;
}

function parseSelector(name: string, views: readonly PluginView[]): Selector | null {
  const pseudo = /::(before|after)$/.exec(name)?.[1];
  if (pseudo) name = name.slice(0, -pseudo.length - 2);
  if (name === ":root") name = "app";
  const [path, modifier, ...extra] = name.split(":");
  if (extra.length || (modifier !== undefined && !isState(modifier))) return null;
  const flags = {
    ...(modifier !== undefined ? { state: modifier } : {}),
    ...(pseudo === "before" || pseudo === "after" ? { pseudo } : {}),
  } satisfies Partial<Selector>;
  const active = modifier === "running" || modifier === "idle" || isVisualSignal(modifier);
  const view = /^view#([a-z0-9-]+)(?: \.([a-z0-9-]+))?$/.exec(path!);
  if (view) {
    const spec = views.find((v) => v.id === view[1]);
    if (
      !spec ||
      (active && spec.placement === "sidebar") ||
      (view[2] && !spec.parts.some((p) => p.id === view[2]))
    )
      return null;
    return { target: "app", view: spec.id, ...(view[2] ? { part: view[2] } : {}), ...flags };
  }
  const pieces = path!.split(" ");
  const target = targets.find((t) => t === pieces.at(-1));
  const within = pieces.length === 2 ? containers.find((t) => t === pieces[0]) : undefined;
  if (
    !target ||
    (pieces.length !== 1 && !within) ||
    (within && (target === "app" || within === target))
  )
    return null;
  if (active && (globalSurfaces.has(target) || (within && globalSurfaces.has(within)))) return null;
  return { target, ...(within ? { within } : {}), ...flags };
}

function layoutField(layout: PluginLayout, key: string, value: string) {
  if ((key === "sidebar" || key === "rail") && (value === "left" || value === "right"))
    layout[key] = value;
  else if (key === "composer" && (value === "top" || value === "bottom")) layout.composer = value;
  else return false;
  return true;
}

// Braces and semicolons cannot occur in values. Each pass consumes whole
// blocks and is bounded, including selector-list expansion and nested media.
export function parseStylesheet(
  source: string,
  art: ReadonlySet<string>,
  views: readonly PluginView[],
): Sheet | null {
  if (source.length > 49152) return null;
  const chunks = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\s+/g, " ")
    .split(/([{}])/)
    .map((s) => s.trim());
  const result: Sheet = { rules: [], animations: [], layout: {}, atrium: {} };
  const used = new Set<string>();
  const declared = new Set<string>();
  let remaining = 1536;
  let cursor = 0;
  let frames = 0;
  function block(condition: Condition, keyframes?: Keyframes): boolean {
    while (cursor < chunks.length - 1) {
      const head = chunks[cursor++]!;
      const open = chunks[cursor++];
      if (open === "}")
        return (
          !head && (condition.media !== undefined || condition.scheme !== undefined || !!keyframes)
        );
      if (!head || open !== "{") return false;
      if (!keyframes) {
        const scheme = /^@(?:media *\(prefers-color-scheme: *(dark|light)\)|(dark|light))$/.exec(
          head,
        );
        if (scheme) {
          if (
            condition.scheme ||
            !block({
              ...condition,
              scheme: (scheme[1] ?? scheme[2]) === "light" ? "light" : "dark",
            })
          )
            return false;
          continue;
        }
        const media = /^@media *\(((?:min|max)-width: *\d{1,4}(?:px|rem))\)$/.exec(head);
        if (media) {
          if (condition.media || !block({ ...condition, media: media[1]! })) return false;
          continue;
        }
        if (head.startsWith("@keyframes ")) {
          const name = head.slice(11);
          if (
            condition.media ||
            condition.scheme ||
            !names.test(name) ||
            declared.has(name) ||
            declared.size >= 32
          )
            return false;
          declared.add(name);
          const item: Keyframes = { name, frames: [] };
          if (!block({}, item) || !item.frames.length) return false;
          result.animations.push(item);
          continue;
        }
      }
      const body = chunks[cursor++];
      if (!body || chunks[cursor++] !== "}") return false;
      const declarations: [string, string][] = [];
      const pairs = body.replace(/;$/, "").split(";");
      if (pairs.length > 64) return false;
      for (const pair of pairs) {
        const separator = pair.indexOf(":");
        const key = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1).trim();
        if (separator <= 0 || --remaining < 0) return false;
        if (!keyframes && head === "@layout") {
          if (condition.scheme || condition.media || !layoutField(result.layout, key, value))
            return false;
        } else if (!keyframes && (head === "@syntax" || head === "@atrium")) {
          if (!/^#[\da-fA-F]{6}$/.test(value) || condition.media) return false;
          if (head === "@atrium") {
            if (key !== "tint") return false;
            if (condition.scheme) result.atrium[condition.scheme] = value;
            else result.atrium = { dark: value, light: value };
          } else {
            if (
              !Object.hasOwn(syntaxScopes, key) &&
              !["text", "background", "inserted", "deleted"].includes(key)
            )
              return false;
            declarations.push(["--syntax-" + key, value]);
          }
        } else {
          if (!properties.has(key) && !themeProperties.has(key) && !variable.test(key))
            return false;
          if (!validValue(value, art)) return false;
          if (key === "position" && !["relative", "static", "absolute"].includes(value))
            return false;
          if (key === "animation") {
            const [name] = value.split(" ");
            if (!name || !names.test(name) || value.replace(/\([^()]*\)/g, "").includes(","))
              return false;
            if (value !== "none") used.add(name);
          }
          if (keyframes && (key === "animation" || key === "transition" || key.startsWith("--")))
            return false;
          declarations.push([key, value]);
        }
      }
      if (keyframes) {
        if (
          ++frames > 256 ||
          !head
            .split(",")
            .every((p) => /^(?:from|to|100%|[0-9]{1,2}(?:\.[0-9]+)?%)$/.test(p.trim()))
        )
          return false;
        keyframes.frames.push({ points: head, declarations });
      } else if (declarations.length) {
        const selectors = head === "@syntax" ? ["app"] : head.split(",");
        if (
          selectors.length > 16 ||
          (remaining -= (selectors.length - 1) * declarations.length) < 0
        )
          return false;
        for (const name of selectors) {
          const selector = parseSelector(name.trim(), views);
          if (!selector || result.rules.length >= 256) return false;
          result.rules.push({ ...condition, ...selector, declarations });
        }
      }
    }
    return !keyframes && !condition.media && !condition.scheme && chunks[cursor] === "";
  }
  if (!block({}) || [...used].some((name) => !declared.has(name))) return null;
  return result.rules.length ||
    Object.keys(result.layout).length ||
    Object.keys(result.atrium).length
    ? result
    : null;
}

export function pluginSheet(visuals: Visuals) {
  if (!visuals.stylesheet) return null;
  return parseStylesheet(
    visuals.stylesheet,
    new Set([...(visuals.art ?? []), ...(visuals.images ?? [])].map((d) => d.id)),
    visuals.views ?? [],
  );
}
