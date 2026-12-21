import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("cafecode/no-effect-barrel-import");

describe("cafecode/no-effect-barrel-import", () => {
  rule.valid("allows subpath imports, allowed Function re-exports, and suppressed barrel imports", [
    `
      import * as Effect from "effect/Effect";
      import * as Schema from "effect/Schema";
      import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
      import { absurd, cast, flow, hole, identity, pipe } from "effect";

      export const run = () => pipe(identity(1), flow(cast, absurd, hole));
      export { Effect, Schema, NodeFileSystem };
    `,
    `
      import * as EffectNamespace from "effect";
      export const x = EffectNamespace;
    `,
    `
      // @effect-diagnostics-next-line importFromBarrel:off
      import { Schema } from "effect";
      export const S = Schema;
    `,
    `
      // @effect-diagnostics importFromBarrel:skip-file
      import { Effect } from "effect";
      import { NodeFileSystem } from "@effect/platform-node";
      export { Effect, NodeFileSystem };
    `,
  ]);

  rule.invalid(
    "reports disallowed named barrel imports from effect and @effect/platform-node",
    [
      `
        import { Effect } from "effect";
        export const e = Effect;
      `,
      `
        import { NodeFileSystem } from "@effect/platform-node";
        export const fs = NodeFileSystem;
      `,
    ],
    (output) => {
      assert.match(output, /barrel module/);
    },
  );
});
