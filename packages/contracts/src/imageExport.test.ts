import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  MAX_PNG_BYTES,
  MAX_PNG_DIMENSION,
  MAX_PNG_PIXELS,
  PngBytesSchema,
  SavePngInputSchema,
  SavePngResultSchema,
} from "./imageExport.ts";

describe("image export capability contracts", () => {
  it("bounds typed PNG bytes independently from their renderer MIME label", () => {
    const decode = Schema.decodeUnknownSync(PngBytesSchema);
    const bytes = new Uint8Array([137, 80, 78, 71]);
    expect(decode(bytes)).toBe(bytes);
    expect(() => decode("data:image/png;base64,private")).toThrow();
    expect(() => decode([137, 80, 78, 71])).toThrow();
    expect(() => decode(new Uint8Array(0))).toThrow();
    const oversizedBytes = new Uint8Array(MAX_PNG_BYTES + 1);
    const oversizedResult = Schema.decodeUnknownResult(PngBytesSchema)(oversizedBytes);
    // SchemaError retains the filter that refused the input. Check its identity
    // without formatting the 32 MiB payload or retaining a copy in diagnostics.
    expect(Result.isFailure(oversizedResult)).toBe(true);
    if (Result.isFailure(oversizedResult)) {
      const issue = oversizedResult.failure.issue;
      expect(issue._tag).toBe("Composite");
      if (issue._tag === "Composite") {
        expect(issue.issues.length).toBe(1);
        const rejection = issue.issues[0];
        expect(rejection?._tag).toBe("Filter");
        if (rejection?._tag === "Filter") {
          expect(rejection.filter).toBe(PngBytesSchema.ast.checks?.at(-1));
        }
      }
    }
    expect(MAX_PNG_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_PNG_DIMENSION).toBe(8192);
    expect(MAX_PNG_PIXELS).toBe(16_777_216);
  });

  it("accepts only a default PNG basename and finite save outcomes", () => {
    const decode = Schema.decodeUnknownSync(SavePngInputSchema);
    const png = new Uint8Array([137, 80, 78, 71]);
    expect(decode({ png, suggestedName: "mermaid-diagram.png" })).toEqual({
      png,
      suggestedName: "mermaid-diagram.png",
    });
    for (const suggestedName of [
      "../private.png",
      "C:\\private.png",
      "/private.png",
      "image.svg",
      "image\u0000.png",
    ])
      expect(() => decode({ png, suggestedName })).toThrow();
    const result = Schema.decodeUnknownSync(SavePngResultSchema);
    for (const outcome of ["saved", "cancelled", "failed"]) expect(result(outcome)).toBe(outcome);
    expect(() => result("/private/saved-file.png")).toThrow();
  });
});
