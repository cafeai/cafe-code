import { defineRule, type Context, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  isEffectDiagnosticSuppressed,
  isInsideEffectGen,
  isUnshadowedGlobal,
} from "../effectDiagnostics.ts";
import { getPropertyName, unwrapExpression } from "../utils.ts";

const CONSOLE_ALTERNATIVES: Readonly<Record<string, string>> = {
  log: "Effect.log or Logger",
  warn: "Effect.logWarning or Logger",
  error: "Effect.logError or Logger",
  info: "Effect.logInfo or Logger",
  debug: "Effect.logDebug or Logger",
  trace: "Effect.logTrace or Logger",
};

const TIMER_ALTERNATIVES: Readonly<Record<string, { inEffect: string; outsideEffect: string }>> = {
  setTimeout: {
    inEffect:
      "Prefer using Effect.sleep or Schedule from Effect instead of setTimeout inside Effect generators.",
    outsideEffect: "Prefer using Effect.sleep or Schedule from Effect instead of setTimeout.",
  },
  setInterval: {
    inEffect:
      "Prefer using Schedule or Effect.repeat from Effect instead of setInterval inside Effect generators.",
    outsideEffect: "Prefer using Schedule or Effect.repeat from Effect instead of setInterval.",
  },
};

function checkGlobalCall(
  node: ESTree.CallExpression,
  context: Context,
): { readonly baseName: string; readonly message: string; readonly inEffect: boolean } | undefined {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee)) return undefined;

  if (callee.value.type === "Identifier") {
    const timerName = callee.value.name;
    const alt = TIMER_ALTERNATIVES[timerName];
    if (alt === undefined || !isUnshadowedGlobal(context, callee.value, timerName)) {
      return undefined;
    }
    const inEffect = isInsideEffectGen(node);
    return {
      baseName: "globalTimers",
      inEffect,
      message: inEffect ? alt.inEffect : alt.outsideEffect,
    };
  }

  if (callee.value.type !== "MemberExpression" || callee.value.computed) {
    return undefined;
  }
  const object = unwrapExpression(callee.value.object);
  if (Option.isNone(object) || object.value.type !== "Identifier") {
    return undefined;
  }
  const property = getPropertyName(callee.value.property);
  if (Option.isNone(property)) return undefined;

  if (
    object.value.name === "Date" &&
    property.value === "now" &&
    isUnshadowedGlobal(context, object.value, "Date")
  ) {
    const inEffect = isInsideEffectGen(node);
    return {
      baseName: "globalDate",
      inEffect,
      message: inEffect
        ? "Prefer using Clock or DateTime from Effect instead of Date.now() inside Effect generators."
        : "Prefer using Clock or DateTime from Effect instead of Date.now().",
    };
  }

  if (
    object.value.name === "Math" &&
    property.value === "random" &&
    isUnshadowedGlobal(context, object.value, "Math")
  ) {
    const inEffect = isInsideEffectGen(node);
    return {
      baseName: "globalRandom",
      inEffect,
      message: inEffect
        ? "Prefer using the Random service from Effect instead of Math.random() inside Effect generators."
        : "Prefer using the Random service from Effect instead of Math.random().",
    };
  }

  if (object.value.name === "console" && isUnshadowedGlobal(context, object.value, "console")) {
    const alt = CONSOLE_ALTERNATIVES[property.value];
    if (alt === undefined) return undefined;
    const inEffect = isInsideEffectGen(node);
    return {
      baseName: "globalConsole",
      inEffect,
      message: inEffect
        ? `Prefer using ${alt} instead of console.${property.value} inside Effect generators.`
        : `Prefer using ${alt} instead of console.${property.value}.`,
    };
  }

  return undefined;
}

/** Disallow unshadowed Date.now(), new Date(), console.*, Math.random(), and
 * setTimeout/setInterval in favor of Effect services (honoring `@effect-diagnostics`). */
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Prefer Effect Clock/DateTime, Logger, Random, and Sleep/Schedule over global Date, console, Math.random, and timers.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const match = checkGlobalCall(node, context);
        if (match === undefined) return;
        const diagnosticName = match.inEffect ? `${match.baseName}InEffect` : match.baseName;
        if (isEffectDiagnosticSuppressed(context, node, diagnosticName)) return;
        context.report({ node, message: match.message });
      },
      NewExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee) || !isUnshadowedGlobal(context, callee.value, "Date")) {
          return;
        }
        const inEffect = isInsideEffectGen(node);
        const diagnosticName = inEffect ? "globalDateInEffect" : "globalDate";
        if (isEffectDiagnosticSuppressed(context, node, diagnosticName)) return;
        context.report({
          node,
          message: inEffect
            ? "Prefer using DateTime from Effect instead of new Date() inside Effect generators."
            : "Prefer using DateTime from Effect instead of new Date().",
        });
      },
    };
  },
});
