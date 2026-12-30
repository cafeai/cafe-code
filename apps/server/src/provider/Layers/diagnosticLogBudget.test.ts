import { logBudgetBytes } from "@cafecode/shared/logging";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
// Test-owned filesystem fixtures exercise the native logger and shared accounting.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as fs from "node:fs";
import { tmpdir } from "node:os";
// Model the actual per-profile log paths on the test host.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";

import { makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
import { makeDiagnosticLogBudget } from "./diagnosticLogBudget.ts";

describe("optional provider log budget", () => {
  it.effect(
    "shares byte admission between both streams, resumes after refresh and preserves other files",
    () =>
      Effect.gen(function* () {
        const root = fs.mkdtempSync(join(tmpdir(), "cafe-diagnostics-"));
        try {
          const budget = makeDiagnosticLogBudget(root);
          const provider = join(root, "provider");
          const path = join(provider, "events.log");
          const native = yield* makeEventNdjsonLogger(path, {
            stream: "native",
            budget,
            batchWindowMs: 0,
          });
          const canonical = yield* makeEventNdjsonLogger(path, {
            stream: "canonical",
            budget,
            batchWindowMs: 0,
          });
          assert.isDefined(native);
          assert.isDefined(canonical);
          if (!native || !canonical) return;
          yield* native.write("pending sample", null);
          assert.deepEqual(fs.readdirSync(provider), []);
          const other = join(root, "server.log");
          fs.writeFileSync(other, "untouched");
          const otherSize = fs.statSync(other).size;
          fs.linkSync(other, join(provider, "alias.log"));
          yield* budget.refresh;
          // No GiB fixture required. Leave room for exactly one small line. Both
          // streams cannot independently spend the same allowance.
          assert.isTrue(budget.reserve(logBudgetBytes - otherSize - 60));
          yield* native.write("first", null);
          yield* canonical.write("second", null);
          const output = join(provider, "_global.log");
          assert.match(fs.readFileSync(output, "utf8"), /first/);
          assert.notMatch(fs.readFileSync(output, "utf8"), /second/);
          yield* budget.refresh;
          assert.isTrue(budget.reserve(logBudgetBytes - otherSize - fs.statSync(output).size));
          assert.isFalse(budget.available());
          yield* native.write("not recorded", null);
          yield* budget.refresh;
          yield* canonical.write("resumed", null);
          yield* canonical.close();
          yield* native.close();
          assert.match(fs.readFileSync(output, "utf8"), /resumed/);
          assert.notMatch(fs.readFileSync(output, "utf8"), /not recorded|second/);
          assert.equal(fs.readFileSync(other, "utf8"), "untouched");
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }),
  );

  it.effect("keeps separate profile allowances and suppresses inconclusive observations", () =>
    Effect.gen(function* () {
      const root = fs.mkdtempSync(join(tmpdir(), "cafe-distinct-diagnostics-"));
      try {
        const first = makeDiagnosticLogBudget(root);
        const secondPath = join(root, "second");
        const second = makeDiagnosticLogBudget(secondPath);
        fs.mkdirSync(join(root, "provider"));
        fs.mkdirSync(join(secondPath, "provider"), { recursive: true });
        yield* first.refresh;
        yield* second.refresh;
        assert.isTrue(first.reserve(logBudgetBytes));
        assert.isFalse(first.available());
        assert.isTrue(second.available());
        fs.renameSync(join(secondPath, "provider"), join(secondPath, "retired"));
        yield* second.refresh;
        assert.isFalse(second.available());
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
