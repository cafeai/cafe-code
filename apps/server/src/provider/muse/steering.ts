import { PositiveInt, TurnId, type MessageId } from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { MuseId } from "./eventSchemas.ts";

const isTurnCommand = Schema.is(
  Schema.Struct({
    viewCursor: MuseId,
    turnId: MuseId,
    commandId: MuseId,
  }),
);
const isInserted = Schema.is(
  Schema.Struct({
    viewCursor: MuseId,
    turnId: Schema.optionalKey(MuseId),
    item: Schema.Struct({
      itemId: MuseId,
      revision: PositiveInt,
      kind: Schema.Literal("userMessage"),
      status: Schema.Literal("completed"),
      steered: Schema.Literal(true),
      turnId: MuseId,
      commandId: MuseId,
    }),
  }),
);

interface Steer {
  readonly messageId: MessageId;
  readonly intentSequence: number;
  readonly target: TurnId;
}

export type MuseSteerReceipt = Pick<Steer, "messageId" | "intentSequence"> & {
  readonly outcome: "submitted" | "unconfirmed" | "cancelled";
  readonly nextTurn: boolean;
};

// The adapter checks the private host, session and exact logical turn before
// calling this controller under the session lock. No prompt or attachment is
// kept here. A command may be consumed once, on its target or the immediate
// native continuation that Muse itself starts from an admitted command.
export function makeMuseSteering(root: TurnId) {
  const pending = new Map<string, Steer>();
  let nativeId = root;
  let priorId: TurnId | undefined;
  let stopping = false;
  let foregroundDone = false;
  return {
    get nativeId() {
      return nativeId;
    },
    get stopping() {
      return stopping;
    },
    stop() {
      stopping = true;
      return Array.from(pending.keys());
    },
    reclaimed(params: unknown): MuseSteerReceipt | undefined {
      if (!stopping || !isTurnCommand(params) || params.turnId !== params.commandId) return;
      const entry = pending.get(params.commandId);
      if (!entry) return;
      pending.delete(params.commandId);
      return {
        messageId: entry.messageId,
        intentSequence: entry.intentSequence,
        outcome: "cancelled",
        nextTurn: false,
      };
    },
    foregroundCompleted() {
      foregroundDone = true;
    },
    canSubmit() {
      return !stopping && !foregroundDone && pending.size < 64;
    },
    admit(commandId: string, input: Pick<Steer, "messageId" | "intentSequence">) {
      pending.set(commandId, {
        messageId: input.messageId,
        intentSequence: input.intentSequence,
        target: nativeId,
      });
    },
    expectsContinuation() {
      return !stopping && Array.from(pending.values()).some((entry) => entry.target === nativeId);
    },
    continueWith(params: unknown) {
      if (
        stopping ||
        !isTurnCommand(params) ||
        params.turnId !== params.commandId ||
        pending.get(params.commandId)?.target !== nativeId
      )
        return false;
      priorId = nativeId;
      nativeId = TurnId.make(params.turnId);
      foregroundDone = false;
      return true;
    },
    inserted(params: unknown): MuseSteerReceipt | undefined {
      if (
        !isInserted(params) ||
        params.item.turnId !== nativeId ||
        (params.turnId !== undefined && params.turnId !== nativeId)
      )
        return;
      const entry = pending.get(params.item.commandId);
      if (!entry || (entry.target !== nativeId && entry.target !== priorId)) return;
      pending.delete(params.item.commandId);
      return {
        messageId: entry.messageId,
        intentSequence: entry.intentSequence,
        outcome: "submitted",
        nextTurn: entry.target !== nativeId,
      };
    },
    unconfirmed(): MuseSteerReceipt[] {
      const receipts: MuseSteerReceipt[] = [];
      for (const { messageId, intentSequence } of pending.values()) {
        receipts.push({ messageId, intentSequence, outcome: "unconfirmed", nextTurn: false });
      }
      pending.clear();
      return receipts;
    },
  };
}

export type MuseSteering = ReturnType<typeof makeMuseSteering>;
