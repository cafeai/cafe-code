import { createRequire } from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Primitive from "effect/unstable/cli/Primitive";
import { describe, expect } from "vitest";

interface TomlOptions {
  readonly maxDepth?: number;
  readonly bigint?: boolean;
}

type ParseToml = (contents: string, options?: TomlOptions) => unknown;

function consumerParser(require: NodeJS.Require): ParseToml {
  const loaded: unknown = require("toml");
  if (
    typeof loaded !== "object" ||
    loaded === null ||
    !("parse" in loaded) ||
    typeof loaded.parse !== "function"
  )
    throw new Error("The consumer's TOML parser has no parse function.");
  const parse = loaded.parse;
  return (contents, options) =>
    Reflect.apply(parse, loaded, options === undefined ? [contents] : [contents, options]);
}

const serverParse = consumerParser(
  createRequire(new URL("../apps/server/package.json", import.meta.url)),
);

function table(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("The parsed TOML value is not a table.");
  return value as Record<string, unknown>;
}

describe("TOML security compatibility", () => {
  it("retains prototype-looking keys as own data without changing native prototypes", () => {
    const key = "cafeTomlSecurityCanary";
    const before = Object.getOwnPropertyDescriptor(Object.prototype, key);
    const root = table(
      serverParse(
        '["__proto__"]\ncafeTomlSecurityCanary = "own data"\n[constructor.prototype]\ncafeTomlSecurityCanary = "also own data"\n',
      ),
    );
    expect(Object.getPrototypeOf(root)).toBeNull();
    expect(Object.getPrototypeOf(table(root.__proto__))).toBeNull();
    expect(table(root.__proto__)[key]).toBe("own data");
    expect(table(table(root.constructor).prototype)[key]).toBe("also own data");
    expect(Object.getOwnPropertyDescriptor(Object.prototype, key)).toEqual(before);
    expect(() =>
      serverParse("items = []\nitems.__proto__.cafeTomlSecurityCanary = true\n"),
    ).toThrow();
    expect(Object.getOwnPropertyDescriptor(Object.prototype, key)).toEqual(before);
  });

  it("rejects unsafe default integers instead of silently rounding them", () => {
    expect(() => serverParse("integer = 9007199254740992\n")).toThrow();
    expect(() => serverParse("integer = -9007199254740992\n")).toThrow();
    expect(table(serverParse("integer = 9007199254740991\n")).integer).toBe(9007199254740991);
  });
});

describe("server TOML configuration options", () => {
  // Keep the actual server configuration's options literal: the parser must
  // preserve every signed int64 value without relaxing its nesting boundary.
  const options: TomlOptions = { maxDepth: 80, bigint: true };

  it("retains full signed int64 values and keeps floats and dates in their ordinary form", () => {
    const root = table(
      serverParse(
        "largest = 9223372036854775807\nsmallest = -9223372036854775808\nhex = 0x7fff_ffff_ffff_ffff\nsafe = 3\nfloat = 1.25\ndate = 1979-05-27\n",
        options,
      ),
    );
    expect(root.largest).toBe(9223372036854775807n);
    expect(root.smallest).toBe(-9223372036854775808n);
    expect(root.hex).toBe(9223372036854775807n);
    expect(root.safe).toBe(3n);
    expect(root.float).toBe(1.25);
    expect(root.date).toBe("1979-05-27");
  });

  it.each([
    "integer = 9223372036854775808\n",
    "integer = -9223372036854775809\n",
    `nested = ${"[".repeat(81)}0${"]".repeat(81)}\n`,
  ])("rejects out-of-range or over-depth configuration input (%#)", (contents) => {
    expect(() => serverParse(contents, options)).toThrow();
  });
});

/** Use only an exact scoped temporary file; no user/provider configuration is read. */
const parseThroughEffectCli = (contents: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-toml-security-" });
    const file = path.join(root, "fixture.toml");
    yield* fs.writeFileString(file, contents);
    return yield* Primitive.fileParse({ format: "toml" }).parse(file);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("keeps the public Effect CLI file parser's ordinary TOML behavior", () =>
  Effect.gen(function* () {
    const parsed = yield* parseThroughEffectCli(
      'label = "Cafe # Code"\nsafe = 42\nenabled = true\n[owner]\nname = "Ada"\n',
    );
    expect(parsed).toEqual({
      label: "Cafe # Code",
      safe: 42,
      enabled: true,
      owner: { name: "Ada" },
    });
  }),
);

it.effect("returns a failure through the public Effect CLI parser for an unsafe integer", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(parseThroughEffectCli("integer = 9007199254740992\n"));
    expect(Exit.isFailure(result)).toBe(true);
  }),
);
