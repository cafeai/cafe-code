import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("cafecode/prefer-schema-over-json");

describe("cafecode/prefer-schema-over-json", () => {
  rule.valid("allows JSON outside Effect contexts, shadowed JSON, and suppressed calls", [
    `
      export const parse = (raw: string) => JSON.parse(raw);
      export const dump = (v: unknown) => JSON.stringify(v);
    `,
    `
      import * as Effect from "effect/Effect";

      export const program = Effect.gen(function* () {
        const helper = () => JSON.parse("{}");
        return helper();
      });
    `,
    `
      import * as Effect from "effect/Effect";

      export const parseShadowed = Effect.gen(function* () {
        const JSON = { parse: (s: string) => s };
        return JSON.parse("{}");
      });
    `,
    `
      import * as Effect from "effect/Effect";

      export const suppressed = Effect.gen(function* () {
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        return JSON.parse("{}");
      });
    `,
    `
      // @effect-diagnostics preferSchemaOverJson:off
      import * as Effect from "effect/Effect";

      export const sectionSuppressed = Effect.try({
        try: () => JSON.stringify({ ok: true }),
        catch: () => "err",
      });
    `,
  ]);

  rule.invalid(
    "reports JSON.parse and JSON.stringify inside Effect.gen, Effect.fn, and Effect.try",
    [
      `
        import * as Effect from "effect/Effect";

        export const inGen = Effect.gen(function* () {
          return JSON.parse("{}");
        });
      `,
      `
        import * as Effect from "effect/Effect";

        export const inFn = Effect.fn("trace")(function* () {
          return JSON.stringify({ a: 1 });
        });
      `,
      `
        import * as Effect from "effect/Effect";

        export const inTrySimple = Effect.try(() => JSON.parse("{}"));
      `,
      `
        import * as Effect from "effect/Effect";

        export const inTryObject = Effect.try({
          try: () => JSON.stringify({ a: 1 }),
          catch: () => new Error("bad"),
        });
      `,
    ],
    (output) => {
      assert.match(output, /Consider using Effect Schema for JSON operations/);
    },
  );
});
