import { assert, describe, it } from "@effect/vitest";
import * as Exit from "effect/Exit";

import { shouldRecordLocalTraceSpan } from "./Observability.ts";

describe("shouldRecordLocalTraceSpan", () => {
  it("omits fast successful sql.transaction spans with routine commit/savepoint events at Info", () => {
    for (const eventName of [
      "db.transaction.commit",
      "db.transaction.savepoint",
      "sql.transaction.commit",
      "sql.transaction.savepoint",
    ]) {
      assert.isFalse(
        shouldRecordLocalTraceSpan(
          {
            name: "sql.transaction",
            durationMs: 2,
            exit: Exit.void,
            events: [[eventName, 1n, {}]],
          },
          "Info",
        ),
        `expected ${eventName} to be treated as routine`,
      );
    }
  });

  it("retains sql.transaction spans with rollback or custom events, failures, slow durations, or verbose trace levels", () => {
    assert.isTrue(
      shouldRecordLocalTraceSpan(
        {
          name: "sql.transaction",
          durationMs: 2,
          exit: Exit.void,
          events: [["db.transaction.rollback", 1n, {}]],
        },
        "Info",
      ),
    );
    assert.isTrue(
      shouldRecordLocalTraceSpan(
        {
          name: "sql.transaction",
          durationMs: 2,
          exit: Exit.void,
          events: [
            ["db.transaction.commit", 1n, {}],
            ["custom.diagnostic", 2n, {}],
          ],
        },
        "Info",
      ),
    );
    assert.isTrue(
      shouldRecordLocalTraceSpan(
        {
          name: "sql.transaction",
          durationMs: 50,
          exit: Exit.void,
          events: [["db.transaction.commit", 1n, {}]],
        },
        "Info",
      ),
    );
    assert.isTrue(
      shouldRecordLocalTraceSpan(
        {
          name: "sql.transaction",
          durationMs: 2,
          exit: Exit.fail("boom"),
          events: [["db.transaction.commit", 1n, {}]],
        },
        "Info",
      ),
    );
    assert.isTrue(
      shouldRecordLocalTraceSpan(
        {
          name: "sql.transaction",
          durationMs: 2,
          exit: Exit.void,
          events: [["db.transaction.commit", 1n, {}]],
        },
        "Debug",
      ),
    );
  });

  it("retains non-hot-leaf spans and filters only fast eventless hot-leaf spans at Info", () => {
    assert.isTrue(
      shouldRecordLocalTraceSpan(
        {
          name: "rpc.request",
          durationMs: 1,
          exit: Exit.void,
          events: [],
        },
        "Info",
      ),
    );
    assert.isFalse(
      shouldRecordLocalTraceSpan(
        {
          name: "sql.execute",
          durationMs: 1,
          exit: Exit.void,
          events: [],
        },
        "Info",
      ),
    );
    assert.isTrue(
      shouldRecordLocalTraceSpan(
        {
          name: "sql.execute",
          durationMs: 1,
          exit: Exit.void,
          events: [["retry", 1n, {}]],
        },
        "Info",
      ),
    );
  });
});
