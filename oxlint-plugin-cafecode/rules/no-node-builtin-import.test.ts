import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("cafecode/no-node-builtin-import");

describe("cafecode/no-node-builtin-import", () => {
  rule.valid("allows Effect services, non-listed Node built-ins, and suppressed imports", [
    `
      import { createHash } from "node:crypto";
      export const digest = () => createHash("sha256");
    `,
    `
      // @effect-diagnostics-next-line nodeBuiltinImport:off - deliberate direct descriptor IO
      import { readFile } from "node:fs/promises";
      export const read = readFile;
    `,
    `
      // @effect-diagnostics nodeBuiltinImport:off
      import { join } from "node:path";
      import { spawn } from "node:child_process";
      export { join, spawn };
    `,
    `
      export function loadDynamically() {
        const fs = require("node:fs");
        return fs;
      }
    `,
  ]);

  rule.invalid(
    "reports top-level Node built-in imports and require calls with Effect counterparts",
    [
      `
        import { readFile } from "node:fs/promises";
        export const f = readFile;
      `,
      `
        import path from "path";
        export const p = path;
      `,
      `
        import http from "node:https";
        export const h = http;
      `,
      `
        const cp = require("node:child_process");
        export const c = cp;
      `,
    ],
    (output) => {
      assert.match(output, /instead of the Node\.js/);
    },
  );
});
