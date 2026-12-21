import { definePlugin } from "@oxlint/plugins";

import noEffectBarrelImport from "./rules/no-effect-barrel-import.ts";
import noEffectGlobals from "./rules/no-effect-globals.ts";
import noInlineSchemaCompile from "./rules/no-inline-schema-compile.ts";
import noNodeBuiltinImport from "./rules/no-node-builtin-import.ts";
import preferSchemaOverJson from "./rules/prefer-schema-over-json.ts";

export default definePlugin({
  meta: {
    name: "cafecode",
  },
  rules: {
    "no-inline-schema-compile": noInlineSchemaCompile,
    "no-effect-barrel-import": noEffectBarrelImport,
    "prefer-schema-over-json": preferSchemaOverJson,
    "no-node-builtin-import": noNodeBuiltinImport,
    "no-effect-globals": noEffectGlobals,
  },
});
