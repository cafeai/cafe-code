import * as Schema from "effect/Schema";
import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import { BehaviorPanel, BehaviorTarget, type BehaviorCatalog } from "./behaviorPlugins.ts";

// Limits are in UTF-16 code units. Both endpoints enforce these independently
// of the WebSocket frame limit. At most one output frame awaits a paint.
export const BEHAVIOR_TERMINAL_INPUT_LIMIT = 1024;
export const BEHAVIOR_TERMINAL_OUTPUT_LIMIT = 16 * 1024;
export const BEHAVIOR_TERMINAL_COLUMNS = 300;
export const BEHAVIOR_TERMINAL_ROWS = 120;
const positive = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }));
const dimensions = {
  cols: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: BEHAVIOR_TERMINAL_COLUMNS })),
  rows: positive(BEHAVIOR_TERMINAL_ROWS),
};
const sessionId = Schema.String.check(Schema.isUUID(4));
const strict = { parseOptions: { onExcessProperty: "error" as const } };
const sequence = positive(Number.MAX_SAFE_INTEGER);
const frame = (limit: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(limit));

export const BehaviorTerminalOpen = Schema.Struct({
  ...BehaviorTarget.fields,
  environmentId: EnvironmentId.check(Schema.isMaxLength(256)),
  threadId: ThreadId.check(Schema.isMaxLength(256)),
  panelId: BehaviorPanel.fields.id,
  ...dimensions,
}).annotate(strict);
export type BehaviorTerminalOpen = typeof BehaviorTerminalOpen.Type;

export function hasBehaviorTerminalGrant(
  catalog: BehaviorCatalog,
  target: BehaviorTarget & { readonly panelId: string },
) {
  return (
    !catalog.recovery &&
    catalog.entries.some(
      (entry) =>
        entry.enabled &&
        entry.plugin.id === target.id &&
        entry.digest === target.digest &&
        entry.activationId === target.activationId &&
        entry.plugin.capabilities.includes("terminal.open") &&
        entry.plugin.panels.some(
          (panel) =>
            panel.id === target.panelId &&
            panel.scope !== "workspace" &&
            panel.blocks.some((block) => block.type === "terminal"),
        ),
    )
  );
}

// Keep a surrogate pair intact when framing either keystrokes or output.
export function terminalFrameLength(data: string, limit: number) {
  if (data.length <= limit) return data.length;
  const last = data.charCodeAt(limit - 1);
  return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
}

export const BehaviorTerminalEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready"), sessionId }),
  Schema.Struct({
    kind: Schema.Literal("output"),
    sequence,
    data: frame(BEHAVIOR_TERMINAL_OUTPUT_LIMIT),
  }),
  Schema.Struct({
    kind: Schema.Literal("closed"),
    reason: Schema.Literals(["ended", "revoked", "limit", "unavailable"]),
  }),
]).annotate(strict);
export type BehaviorTerminalEvent = typeof BehaviorTerminalEvent.Type;

export const BehaviorTerminalControl = Schema.Struct({
  sessionId,
  sequence,
  command: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("input"), data: frame(BEHAVIOR_TERMINAL_INPUT_LIMIT) }),
    Schema.Struct({ kind: Schema.Literal("resize"), ...dimensions }),
    Schema.Struct({ kind: Schema.Literal("ack"), output: sequence }),
    Schema.Struct({ kind: Schema.Literal("keepAlive") }),
    Schema.Struct({ kind: Schema.Literal("stop") }),
  ]),
}).annotate(strict);
export type BehaviorTerminalControl = typeof BehaviorTerminalControl.Type;
