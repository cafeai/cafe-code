import {
  EnvironmentId,
  ThreadId,
  type BehaviorEntry,
  type BehaviorTerminalControl,
  type BehaviorTerminalEvent,
  type BehaviorTerminalOpen,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { createBehaviorTerminals } from "./terminal.ts";

export const openTerminal: BehaviorTerminalOpen = {
  id: "hatch",
  digest: "b".repeat(64),
  activationId: "6b09be37-631e-4337-9362-46eac8388755",
  environmentId: EnvironmentId.make("server"),
  threadId: ThreadId.make("thread"),
  panelId: "shell",
  cols: 80,
  rows: 24,
};

export const entry: BehaviorEntry = {
  enabled: true,
  digest: openTerminal.digest,
  activationId: openTerminal.activationId,
  plugin: {
    id: openTerminal.id,
    name: "Hatch",
    version: "1.0.0",
    policies: [],
    capabilities: ["commands.register", "panels.open", "terminal.open"],
    commands: [{ id: "open", title: "Open", action: { kind: "openPanel", panelId: "shell" } }],
    panels: [{ id: "shell", title: "Shell", blocks: [{ type: "terminal" }] }],
  },
};

export function connect(broker: ReturnType<typeof createBehaviorTerminals>) {
  return Effect.gen(function* () {
    const events = yield* Queue.bounded<BehaviorTerminalEvent>(8);
    const consume = yield* broker.open(openTerminal).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped(),
    );
    const next = Queue.take(events);
    const first = yield* next;
    if (first.kind !== "ready") throw new Error("Expected a ready terminal.");
    const { sessionId } = first;
    let sequence = 0;
    const send = (command: BehaviorTerminalControl["command"]) =>
      broker.control({ sessionId, sequence: ++sequence, command });
    return { sessionId, next, send, consume };
  });
}
