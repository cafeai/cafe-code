import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import {
  isEffectDiagnosticSuppressed,
  isEffectMember,
  isInsideEffectGen,
  isUnshadowedGlobal,
} from "../effectDiagnostics.ts";
import { getPropertyName, unwrapExpression } from "../utils.ts";

function findEnclosingEffectTry(
  jsonCall: ESTree.CallExpression,
): ESTree.CallExpression | undefined {
  let lazyFn: ESTree.ArrowFunctionExpression | ESTree.Function | undefined;
  const parent = jsonCall.parent;
  if (parent === null) return undefined;

  if (
    parent.type === "ArrowFunctionExpression" &&
    parent.body === jsonCall &&
    parent.params.length === 0 &&
    !parent.typeParameters
  ) {
    lazyFn = parent;
  } else if (parent.type === "ReturnStatement" && parent.argument === jsonCall) {
    const block = parent.parent;
    if (block !== null && block.type === "BlockStatement" && block.body.length === 1) {
      const fn = block.parent;
      if (
        fn !== null &&
        (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression") &&
        fn.params.length === 0 &&
        !fn.typeParameters
      ) {
        lazyFn = fn;
      }
    }
  }

  if (lazyFn === undefined) return undefined;
  const lazyParent = lazyFn.parent;
  if (lazyParent === null) return undefined;

  if (lazyParent.type === "CallExpression" && lazyParent.arguments[0] === lazyFn) {
    return isEffectMember(unwrapExpression(lazyParent.callee), "try") ? lazyParent : undefined;
  }

  if (
    lazyParent.type === "Property" &&
    !lazyParent.computed &&
    lazyParent.kind === "init" &&
    lazyParent.value === lazyFn
  ) {
    const keyName = getPropertyName(lazyParent.key);
    if (Option.isNone(keyName) || keyName.value !== "try") return undefined;
    const objLiteral = lazyParent.parent;
    if (objLiteral !== null && objLiteral.type === "ObjectExpression") {
      const callExpr = objLiteral.parent;
      if (
        callExpr !== null &&
        callExpr.type === "CallExpression" &&
        callExpr.arguments[0] === objLiteral &&
        isEffectMember(unwrapExpression(callExpr.callee), "try")
      ) {
        return callExpr;
      }
    }
  }

  return undefined;
}

/** Suggest Effect Schema JSON codecs instead of throwing `JSON.parse`/`JSON.stringify`
 * inside `Effect.gen` / `Effect.fn` or `Effect.try(() => ...)`. */
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Prefer Effect Schema JSON codecs over JSON.parse/JSON.stringify inside Effect generators or Effect.try.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (
          Option.isNone(callee) ||
          callee.value.type !== "MemberExpression" ||
          callee.value.computed
        ) {
          return;
        }
        const object = unwrapExpression(callee.value.object);
        if (Option.isNone(object) || !isUnshadowedGlobal(context, object.value, "JSON")) {
          return;
        }
        const method = getPropertyName(callee.value.property);
        if (Option.isNone(method) || (method.value !== "parse" && method.value !== "stringify")) {
          return;
        }
        if (findEnclosingEffectTry(node) === undefined && !isInsideEffectGen(node)) {
          return;
        }
        if (isEffectDiagnosticSuppressed(context, node, "preferSchemaOverJson")) {
          return;
        }
        context.report({
          node,
          message:
            "Consider using Effect Schema for JSON operations instead of JSON.parse/JSON.stringify.",
        });
      },
    };
  },
});
