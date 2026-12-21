import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("cafecode/no-effect-globals");

describe("cafecode/no-effect-globals", () => {
  rule.valid("allows shadowed bindings, crypto.randomUUID, and matching diagnostic suppressions", [
    `
      import { setTimeout } from "node:timers/promises";

      export function shadowed(console: { log: (s: string) => void }, Math: { random: () => number }) {
        const Date = { now: () => 0 };
        console.log("ok");
        return Date.now() + Math.random();
      }

      export const wait = () => setTimeout(10);
      export const uuid = () => crypto.randomUUID();
    `,
    `
      // @effect-diagnostics globalDate:off globalTimers:off
      export const now = Date.now();
      export const created = new Date();
      export const timer = setTimeout(() => undefined, 10);
    `,
    `
      import * as Effect from "effect/Effect";

      export const program = Effect.gen(function* () {
        // @effect-diagnostics-next-line globalDateInEffect:off
        const now = Date.now();
        const nested = () => {
          // @effect-diagnostics-next-line globalDate:off
          return new Date(now);
        };
        return nested();
      });
    `,
  ]);

  rule.invalid(
    "reports global Date, console, Math.random, and timer calls with context-specific suffixes",
    [
      `
        export const now = Date.now();
      `,
      `
        export const created = new Date();
      `,
      `
        console.warn("hello");
      `,
      `
        export const n = Math.random();
      `,
      `
        setTimeout(() => undefined, 10);
      `,
      `
        import * as Effect from "effect/Effect";

        // File-level globalDate:off must not silence globalDateInEffect inside Effect.gen
        // @effect-diagnostics globalDate:off
        export const eff = Effect.gen(function* () {
          return Date.now();
        });
      `,
    ],
    (output) => {
      assert.match(output, /Prefer using .* from Effect|Prefer using Effect\./);
    },
  );
});
