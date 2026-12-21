import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isEffectDiagnosticSuppressed } from "../effectDiagnostics.ts";
import { isIdentifier, unwrapExpression } from "../utils.ts";

interface ModuleAlternative {
  readonly alternative: string;
  readonly module: string;
  readonly package: string;
}

const NODE_BUILTIN_ALTERNATIVES = new Map<string, ModuleAlternative>([
  ["fs", { alternative: "FileSystem", module: "fs", package: "effect" }],
  ["node:fs", { alternative: "FileSystem", module: "fs", package: "effect" }],
  ["fs/promises", { alternative: "FileSystem", module: "fs", package: "effect" }],
  ["node:fs/promises", { alternative: "FileSystem", module: "fs", package: "effect" }],
  ["path", { alternative: "Path", module: "path", package: "effect" }],
  ["node:path", { alternative: "Path", module: "path", package: "effect" }],
  ["path/posix", { alternative: "Path", module: "path", package: "effect" }],
  ["node:path/posix", { alternative: "Path", module: "path", package: "effect" }],
  ["path/win32", { alternative: "Path", module: "path", package: "effect" }],
  ["node:path/win32", { alternative: "Path", module: "path", package: "effect" }],
  ["child_process", { alternative: "ChildProcess", module: "child_process", package: "effect" }],
  [
    "node:child_process",
    { alternative: "ChildProcess", module: "child_process", package: "effect" },
  ],
  ["http", { alternative: "HttpClient", module: "http", package: "effect/unstable/http" }],
  ["node:http", { alternative: "HttpClient", module: "http", package: "effect/unstable/http" }],
  ["https", { alternative: "HttpClient", module: "https", package: "effect/unstable/http" }],
  ["node:https", { alternative: "HttpClient", module: "https", package: "effect/unstable/http" }],
]);

/** Warn on top-level Node.js built-in imports that have Effect-native services. */
export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Prefer Effect-native FileSystem, Path, ChildProcess, and HttpClient services over Node.js built-ins.",
    },
  },
  createOnce(context) {
    return {
      ImportDeclaration(node) {
        if (node.parent?.type !== "Program" || typeof node.source.value !== "string") {
          return;
        }
        const match = NODE_BUILTIN_ALTERNATIVES.get(node.source.value);
        if (!match || isEffectDiagnosticSuppressed(context, node.source, "nodeBuiltinImport")) {
          return;
        }
        context.report({
          node: node.source,
          message: `Prefer using ${match.alternative} from ${match.package} instead of the Node.js '${match.module}' module.`,
        });
      },
      VariableDeclaration(node) {
        if (node.parent?.type !== "Program") return;
        for (const declarator of node.declarations) {
          const init = unwrapExpression(declarator.init);
          if (Option.isNone(init) || init.value.type !== "CallExpression") continue;
          if (!isIdentifier(unwrapExpression(init.value.callee), "require")) continue;
          if (init.value.arguments.length !== 1) continue;
          const arg = init.value.arguments[0];
          if (arg === undefined || arg.type !== "Literal" || typeof arg.value !== "string") {
            continue;
          }
          const match = NODE_BUILTIN_ALTERNATIVES.get(arg.value);
          if (!match || isEffectDiagnosticSuppressed(context, arg, "nodeBuiltinImport")) {
            continue;
          }
          context.report({
            node: arg,
            message: `Prefer using ${match.alternative} from ${match.package} instead of the Node.js '${match.module}' module.`,
          });
        }
      },
    };
  },
});
