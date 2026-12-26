import * as Schema from "effect/Schema";
import { BehaviorCollection as CollectionRule } from "@cafecode/contracts";

const outcome = Schema.Literals(["completed", "interrupted", "error"]);
const localId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u));
const sequence = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
// The CLI accepts synthetic identities only. No titles, content or ambient
// account lookups are needed to replay a fixture.
const fixtureId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u));
const target = { threadId: fixtureId, turnId: fixtureId };

const input = Schema.Union([
  Schema.Struct({ type: Schema.Literal("turn.settled"), sequence, ...target, outcome }),
  Schema.Struct({ type: Schema.Literal("turn.reopened"), sequence, ...target }),
  Schema.Struct({ type: Schema.Literal("gap"), sequence }),
  Schema.Struct({ type: Schema.Literal("command"), id: localId, ...target, rowSequence: sequence }),
]);
export type CollectionInput = typeof input.Type;
export const CollectionSimulation = Schema.Struct({
  collection: CollectionRule,
  inputs: Schema.Array(input).check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
}).check(
  Schema.makeFilter(({ collection, inputs }) =>
    inputs.every((item) => item.type !== "command" || item.id === collection.dismiss),
  ),
);
type Simulation = typeof CollectionSimulation.Type;

export type CollectionRow = Omit<Extract<CollectionInput, { type: "turn.settled" }>, "type">;
export interface CollectionState {
  readonly cursor: number;
  readonly rows: readonly CollectionRow[];
  readonly evictions: number;
  readonly gaps: number;
}

export const emptyCollection: CollectionState = Object.freeze({
  cursor: 0,
  rows: Object.freeze([]),
  evictions: 0,
  gaps: 0,
});

/** Return a complete next state. A caller can discard this value on any
 * activation conflict without undoing individual changes to rows or cursor. */
export function reduceCollection(
  rule: CollectionRule,
  state: CollectionState,
  item: CollectionInput,
): CollectionState {
  if (item.type === "command") {
    // Two clients may dismiss the same row, or a turn may settle again with
    // the same ID. A client cannot erase a result it hasn't actually seen.
    if (item.id !== rule.dismiss) return state;
    const row = state.rows.find((entry) => entry.threadId === item.threadId);
    if (!row || row.sequence !== item.rowSequence || row.turnId !== item.turnId) return state;
    return { ...state, rows: state.rows.filter((entry) => entry !== row) };
  }
  if (item.sequence <= state.cursor) return state;
  const advanced = { ...state, cursor: item.sequence };
  // A gap is explicit. Hard deletion can leave holes in the sequence
  // without losing any events that still refer to accessible threads.
  if (item.type === "gap") return { ...advanced, rows: [], gaps: state.gaps + 1 };
  if (item.type === "turn.reopened") {
    return {
      ...advanced,
      rows: state.rows.filter(
        (entry) => entry.threadId !== item.threadId || entry.turnId !== item.turnId,
      ),
    };
  }
  const operation = rule.on[item.outcome];
  if (operation === "ignore") return advanced;
  const remaining = state.rows.filter((entry) => entry.threadId !== item.threadId);
  if (operation === "drop") return { ...advanced, rows: remaining };
  const { threadId, turnId, sequence, outcome } = item;
  return {
    ...advanced,
    rows: [{ threadId, turnId, sequence, outcome }, ...remaining.slice(0, rule.limit - 1)],
    evictions: state.evictions + Math.max(0, remaining.length + 1 - rule.limit),
  };
}

export function simulateCollection({ collection, inputs }: Simulation) {
  let state = emptyCollection;
  let staleCommands = 0;
  let replays = 0;
  for (const item of inputs) {
    const next = reduceCollection(collection, state, item);
    if (next === state) {
      if (item.type === "command") staleCommands++;
      else replays++;
    }
    state = next;
  }
  return { collection: collection.id, ...state, staleCommands, replays };
}
