import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import { ServerRemoveKeybindingInput } from "./server.ts";
import { KeybindingRule, ResolvedKeybindingRule } from "./keybindings.ts";

const decode = <S extends Schema.Top>(
  schema: S,
  input: unknown,
): Effect.Effect<Schema.Schema.Type<S>, Schema.SchemaError, never> =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

const decodeResolvedRule = Schema.decodeUnknownEffect(ResolvedKeybindingRule as never);

it.effect("rejects invalid command values", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decode(KeybindingRule, {
        key: "mod+j",
        command: "script.Test.run",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("accepts dynamic script run commands", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(KeybindingRule, {
      key: "mod+r",
      command: "script.setup.run",
    });
    assert.strictEqual(parsed.command, "script.setup.run");
  }),
);

it.effect("drops unknown fields in resolved keybinding rules", () =>
  decodeResolvedRule({
    command: "commandPalette.toggle",
    shortcut: {
      key: "j",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: true,
    },
    key: "mod+j",
  }).pipe(
    Effect.map((parsed) => {
      const view = parsed as Record<string, unknown>;
      assert.strictEqual("key" in view, false);
      assert.strictEqual(view.command, "commandPalette.toggle");
    }),
  ),
);

it.effect("distinguishes an explicit command reset from deleting one shortcut", () =>
  Effect.gen(function* () {
    const target = { command: "chat.new", key: "mod+n", when: "composerFocused" } as const;
    const reset = { command: "chat.new", resetToDefault: true } as const;
    assert.deepEqual(yield* decode(ServerRemoveKeybindingInput, target), target);
    assert.deepEqual(yield* decode(ServerRemoveKeybindingInput, reset), reset);
    for (const incomplete of [{ command: "chat.new" }, { ...reset, resetToDefault: false }]) {
      assert.strictEqual(
        (yield* Effect.exit(decode(ServerRemoveKeybindingInput, incomplete)))._tag,
        "Failure",
      );
    }
  }),
);
