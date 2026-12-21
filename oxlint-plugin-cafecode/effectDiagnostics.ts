import type { Context, ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "./utils.ts";

interface SectionOverride {
  readonly pos: number;
  readonly rule: string;
  readonly level: string;
}

interface NextLineOverride {
  readonly rule: string;
  readonly level: string;
}

interface ParsedEffectDiagnostics {
  readonly skippedRules: ReadonlySet<string>;
  readonly sectionOverrides: readonly SectionOverride[];
  readonly nextLineOverrides: ReadonlyMap<number, readonly NextLineOverride[]>;
}

const DIRECTIVE_REGEX =
  /@effect-diagnostics(-next-line)?((?:\s+(?:[a-zA-Z0-9/]+|\*):(?:off|warning|error|message|suggestion|skip-file))+)/gi;

const CONTAINER_NODE_TYPES = new Set([
  "Program",
  "BlockStatement",
  "ClassBody",
  "TSModuleBlock",
  "SwitchCase",
  "StaticBlock",
]);

const parsedCache = new WeakMap<ESTree.Program, ParsedEffectDiagnostics>();

function findNextTokenStart(text: string, fromOffset: number): number {
  let pos = fromOffset;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      pos += 1;
      continue;
    }
    if (text.startsWith("//", pos)) {
      const nl = text.indexOf("\n", pos + 2);
      pos = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (text.startsWith("/*", pos)) {
      const end = text.indexOf("*/", pos + 2);
      if (end === -1) return text.length;
      pos = end + 2;
      continue;
    }
    break;
  }
  return pos;
}

function getParsedEffectDiagnostics(context: Context): ParsedEffectDiagnostics {
  const cached = parsedCache.get(context.sourceCode.ast);
  if (cached !== undefined) return cached;

  const skippedRules = new Set<string>();
  const sectionOverrides: SectionOverride[] = [];
  const nextLineOverrides = new Map<number, NextLineOverride[]>();
  const text = context.sourceCode.text;

  for (const comment of context.sourceCode.getAllComments()) {
    DIRECTIVE_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DIRECTIVE_REGEX.exec(comment.value)) !== null) {
      const isNextLine = match[1] !== undefined && match[1].toLowerCase() === "-next-line";
      const rulesText = match[2];
      if (!rulesText) continue;

      const pairs = rulesText.trim().split(/\s+/u);
      for (const pair of pairs) {
        const separator = pair.indexOf(":");
        if (separator <= 0) continue;
        const rawRule = pair.slice(0, separator).toLowerCase();
        const rule = rawRule.startsWith("effect/") ? rawRule.slice("effect/".length) : rawRule;
        const level = pair.slice(separator + 1).toLowerCase();
        if (!rule || !level) continue;

        if (level === "skip-file") {
          skippedRules.add(rule);
        }

        if (isNextLine) {
          const nextTokenStart = findNextTokenStart(text, comment.range[1]);
          const list = nextLineOverrides.get(nextTokenStart) ?? [];
          list.push({ rule, level });
          nextLineOverrides.set(nextTokenStart, list);
        } else {
          sectionOverrides.push({ pos: comment.range[1], rule, level });
        }
      }
    }
  }

  sectionOverrides.sort((a, b) => a.pos - b.pos);
  const parsed: ParsedEffectDiagnostics = {
    skippedRules,
    sectionOverrides,
    nextLineOverrides,
  };
  parsedCache.set(context.sourceCode.ast, parsed);
  return parsed;
}

/** Check whether an `@effect-diagnostics` or `@effect-diagnostics-next-line`
 * comment suppresses the given diagnostic rule at `node`. */
export function isEffectDiagnosticSuppressed(
  context: Context,
  node: ESTree.Node,
  diagnosticName: string,
): boolean {
  const lowerRule = diagnosticName.toLowerCase();
  const parsed = getParsedEffectDiagnostics(context);

  if (parsed.skippedRules.has(lowerRule) || parsed.skippedRules.has("*")) {
    return true;
  }

  if (parsed.nextLineOverrides.size > 0) {
    let current: ESTree.Node | null = node;
    while (current !== null) {
      if (CONTAINER_NODE_TYPES.has(current.type)) break;
      const entries = parsed.nextLineOverrides.get(current.range[0]);
      if (entries !== undefined) {
        let matchedLevel: string | undefined;
        for (const entry of entries) {
          if (entry.rule === lowerRule || entry.rule === "*") {
            matchedLevel = entry.level;
          }
        }
        if (matchedLevel !== undefined) {
          return matchedLevel === "off" || matchedLevel === "skip-file";
        }
      }
      current = current.parent;
    }
  }

  const nodePos = node.range[0];
  let sectionLevel: string | undefined;
  for (const override of parsed.sectionOverrides) {
    if (override.pos > nodePos) break;
    if (override.rule === lowerRule || override.rule === "*") {
      sectionLevel = override.level;
    }
  }

  return sectionLevel === "off" || sectionLevel === "skip-file";
}

/** Return true if `expr` is `Effect.<method>`. */
export function isEffectMember(expr: Option.Option<ESTree.Node>, method: string): boolean {
  if (Option.isNone(expr) || expr.value.type !== "MemberExpression" || expr.value.computed) {
    return false;
  }
  const object = unwrapExpression(expr.value.object);
  const property = getPropertyName(expr.value.property);
  return isIdentifier(object, "Effect") && Option.isSome(property) && property.value === method;
}

/** Walk up to the nearest enclosing function and return true iff it is a
 * generator passed directly to `Effect.gen`, `Effect.fn`, or `Effect.fnUntraced`. */
export function isInsideEffectGen(node: ESTree.Node): boolean {
  let current: ESTree.Node | null = node.parent;
  while (current !== null) {
    if (
      current.type === "FunctionExpression" ||
      current.type === "FunctionDeclaration" ||
      current.type === "ArrowFunctionExpression"
    ) {
      if (current.type !== "FunctionExpression" || !current.generator) {
        return false;
      }
      const parent = current.parent;
      if (parent === null || parent.type !== "CallExpression") {
        return false;
      }
      const callee = unwrapExpression(parent.callee);
      if (isEffectMember(callee, "gen")) {
        return parent.arguments.includes(current);
      }
      if (isEffectMember(callee, "fnUntraced") || isEffectMember(callee, "fn")) {
        return parent.arguments[0] === current;
      }
      if (
        Option.isSome(callee) &&
        callee.value.type === "CallExpression" &&
        isEffectMember(unwrapExpression(callee.value.callee), "fn")
      ) {
        return parent.arguments[0] === current;
      }
      return false;
    }
    current = current.parent;
  }
  return false;
}

/** Return true if `node` is an Identifier matching `name` that is not shadowed
 * by any local, parameter, import, catch, or module binding. */
export function isUnshadowedGlobal(context: Context, node: ESTree.Node, name: string): boolean {
  if (node.type !== "Identifier" || node.name !== name) return false;
  let scope = context.sourceCode.getScope(node) as ReturnType<
    typeof context.sourceCode.getScope
  > | null;
  while (scope !== null) {
    if (scope.type !== "global" && scope.set.has(name)) {
      return false;
    }
    scope = scope.upper;
  }
  return true;
}
