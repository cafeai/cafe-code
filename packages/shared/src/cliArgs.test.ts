import { describe, expect, it } from "vitest";

import { parseCliArgs } from "./cliArgs.ts";

describe("parseCliArgs", () => {
  it("returns an empty result for every empty input shape", () => {
    for (const input of ["", "   ", []] as const) {
      expect(parseCliArgs(input)).toEqual({ flags: {}, positionals: [] });
    }
  });

  it("parses boolean, key=value, whitespace-separated flags and positionals", () => {
    expect(parseCliArgs("  --chrome   --effort=high  --model claude-sonnet-4-6  ")).toEqual({
      flags: { chrome: null, effort: "high", model: "claude-sonnet-4-6" },
      positionals: [],
    });
    expect(parseCliArgs(["1.2.3", "--root", "/path", "--github-output"])).toEqual({
      flags: { root: "/path", "github-output": null },
      positionals: ["1.2.3"],
    });
  });

  it("ignores bare -- with no flag name", () => {
    expect(parseCliArgs("--")).toEqual({ flags: {}, positionals: [] });
  });

  it("boolean flag does not consume next token as value", () => {
    expect(parseCliArgs(["--github-output", "1.2.3"], { booleanFlags: ["github-output"] })).toEqual(
      {
        flags: { "github-output": null },
        positionals: ["1.2.3"],
      },
    );
  });

  it("non-boolean flag still consumes next token", () => {
    expect(parseCliArgs(["--root", "/path", "1.2.3"], { booleanFlags: ["github-output"] })).toEqual(
      {
        flags: { root: "/path" },
        positionals: ["1.2.3"],
      },
    );
  });

  it("mixes boolean and value flags with positionals", () => {
    expect(
      parseCliArgs(["--github-output", "--root", "/path", "1.2.3"], {
        booleanFlags: ["github-output"],
      }),
    ).toEqual({
      flags: { "github-output": null, root: "/path" },
      positionals: ["1.2.3"],
    });
  });
});
