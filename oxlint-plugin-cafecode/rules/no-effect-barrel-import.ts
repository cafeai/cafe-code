import { defineRule } from "@oxlint/plugins";

import { isEffectDiagnosticSuppressed } from "../effectDiagnostics.ts";

const BARREL_MODULES = new Set(["effect", "@effect/platform-node"]);
const ALLOWED_EFFECT_NAMED_EXPORTS = new Set([
  "absurd",
  "cast",
  "flow",
  "hole",
  "identity",
  "pipe",
]);

/** Reject named imports from `effect` and `@effect/platform-node` barrels
 * (except Effect's six direct Function utility re-exports). */
export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow named barrel imports from effect and @effect/platform-node; import from subpath modules instead.",
    },
  },
  createOnce(context) {
    return {
      ImportDeclaration(node) {
        if (typeof node.source.value !== "string" || !BARREL_MODULES.has(node.source.value)) {
          return;
        }
        const moduleName = node.source.value;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          const importedName =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
          if (moduleName === "effect" && ALLOWED_EFFECT_NAMED_EXPORTS.has(importedName)) {
            continue;
          }
          if (isEffectDiagnosticSuppressed(context, specifier, "importFromBarrel")) {
            continue;
          }
          context.report({
            node: specifier,
            message: `Importing "${importedName}" from barrel module "${moduleName}" is not allowed; import from a specific subpath module instead.`,
          });
        }
      },
    };
  },
});
