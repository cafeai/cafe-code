import * as Schema from "effect/Schema";
import { visit } from "jsonc-parser";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
function invalid(): never {
  throw new Error("Invalid behavior document");
}

// JSON decoding normally keeps only the last value for a repeated key. Reject
// ambiguity (including escaped spellings) and cap nesting before schema work.
export function readBehaviorDocument(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const stack: Set<string>[] = [];
  function enter() {
    if (stack.length >= 16) invalid();
    stack.push(new Set());
  }
  function leave() {
    stack.pop();
  }
  visit(
    text,
    {
      onError: invalid,
      onObjectBegin: enter,
      onObjectEnd: leave,
      onArrayBegin: enter,
      onArrayEnd: leave,
      onObjectProperty(key) {
        const keys = stack.at(-1);
        if (!keys || keys.has(key)) invalid();
        keys.add(key);
      },
    },
    { disallowComments: true },
  );
  return decodeJson(text);
}
