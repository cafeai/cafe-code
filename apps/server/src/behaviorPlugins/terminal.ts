import { randomUUID } from "node:crypto";
import {
  BEHAVIOR_TERMINAL_OUTPUT_LIMIT,
  BehaviorTerminalControl,
  BehaviorTerminalOpen,
  hasBehaviorTerminalGrant,
  terminalFrameLength,
  type BehaviorTerminalEvent,
  type EnvironmentId,
  type ThreadId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { BehaviorPluginsShape } from "./BehaviorPlugins.ts";
import { loadTerminal, type TerminalProcess } from "./terminalPty.ts";

type Registry = Pick<BehaviorPluginsShape, "current" | "stream">;
type Reason = Extract<BehaviorTerminalEvent, { kind: "closed" }>["reason"];
type Session = {
  readonly apply: (input: BehaviorTerminalControl) => Effect.Effect<boolean>;
  readonly close: (reason: Reason) => void;
};
interface Options {
  readonly plugins: Registry;
  readonly checkOwner: Effect.Effect<boolean>;
  readonly environmentId: Effect.Effect<EnvironmentId>;
  readonly workspace: (threadId: ThreadId) => Effect.Effect<string | null>;
  readonly load?: typeof loadTerminal;
}

// Connections share only a count of reservations, never handles, input,
// output or process IDs. Include in-flight starts in every limit.
const reservations = new WeakMap<Registry, Map<string, string>>();
const validOpen = Schema.is(BehaviorTerminalOpen);
const validControl = Schema.is(BehaviorTerminalControl);

// A connection owns a private namespace. Even the same signed-in owner
// cannot adopt a shell after reconnecting, or control one from another tab.
export function createBehaviorTerminals({
  plugins,
  checkOwner,
  environmentId,
  workspace,
  load = loadTerminal,
}: Options) {
  const slots = reservations.get(plugins) ?? new Map<string, string>();
  reservations.set(plugins, slots);
  const sessions = new Map<string, Session>();
  let disconnected = false;

  const open = (input: BehaviorTerminalOpen) => {
    const granted = () => hasBehaviorTerminalGrant(plugins.current(), input);
    return Stream.callback<BehaviorTerminalEvent>(
      (queue) => {
        const sessionId = randomUUID();
        let process: TerminalProcess | undefined;
        let ended = false;
        let pending = "";
        let output = 0;
        let awaiting = false;
        let sequence = 0;
        let busy = false;
        let idleTicks = 0;
        let pendingTicks = 0;
        const listeners: Array<{ dispose(): void }> = [];

        const close = (reason: Reason) => {
          if (ended) return;
          ended = true;
          sessions.delete(sessionId);
          slots.delete(sessionId);
          pending = "";
          for (const listener of listeners) {
            try {
              listener.dispose();
            } catch {
              /* Still retire the process. */
            }
          }
          try {
            process?.terminate();
          } catch {
            reason = "unavailable";
          }
          Queue.offerUnsafe(queue, { kind: "closed", reason });
          Queue.endUnsafe(queue);
        };

        const pump = () => {
          if (ended || !process || awaiting) return;
          if (!granted()) return close("revoked");
          if (!pending.length) return process.resume();
          // The decoder can hand us a 64 KiB read, or a last read after pause.
          const length = terminalFrameLength(pending, BEHAVIOR_TERMINAL_OUTPUT_LIMIT);
          const data = pending.slice(0, length);
          pending = pending.slice(length);
          awaiting = true;
          pendingTicks = 0;
          if (!Queue.offerUnsafe(queue, { kind: "output", sequence: ++output, data }))
            close("limit");
        };

        const start = Effect.gen(function* () {
          if (
            disconnected ||
            !validOpen(input) ||
            !granted() ||
            !(yield* checkOwner) ||
            (yield* environmentId) !== input.environmentId
          )
            return close("revoked");
          yield* Effect.addFinalizer(() => Effect.sync(() => close("ended")));
          if (disconnected || ended) return close("ended");
          if (
            sessions.size >= 2 ||
            slots.size >= 8 ||
            [...slots.values()].filter((id) => id === input.id).length >= 4
          )
            return close("limit");
          slots.set(sessionId, input.id);
          const here = Effect.suspend(() => workspace(input.threadId));
          let directory: string | null = null;
          const apply = ({ command, sequence: next }: BehaviorTerminalControl) =>
            Effect.suspend(() => {
              // Stop bypasses the control queue, including a blocked input write.
              if (command.kind === "stop") {
                close("ended");
                return Effect.succeed(true);
              }
              if (ended || !process || busy || next !== sequence + 1) return Effect.succeed(false);
              if (command.kind === "ack" && (!awaiting || command.output !== output))
                return Effect.succeed(false);
              busy = true;
              return Effect.gen(function* () {
                if (
                  !granted() ||
                  (command.kind === "input" && (yield* here) !== directory) ||
                  !(yield* checkOwner) ||
                  !granted()
                ) {
                  close("revoked");
                  return false;
                }
                if (ended || !process) return false;
                idleTicks = 0;
                sequence = next;
                switch (command.kind) {
                  case "input":
                    if (!(yield* process.send(command.data))) close("unavailable");
                    break;
                  case "resize":
                    process.resize(command.cols, command.rows);
                    break;
                  case "ack":
                    awaiting = false;
                    pump();
                    break;
                  case "keepAlive":
                    break;
                }
                return !ended;
              }).pipe(
                Effect.timeout("3 seconds"),
                Effect.catchCause(() =>
                  Effect.sync(() => {
                    close("unavailable");
                    return false;
                  }),
                ),
                Effect.onInterrupt(() => Effect.sync(() => close("ended"))),
                Effect.ensuring(
                  Effect.sync(() => {
                    busy = false;
                  }),
                ),
              );
            });
          sessions.set(sessionId, { apply, close });
          const spawn = yield* load;
          directory = yield* here;
          if (
            ended ||
            !directory ||
            !directory.startsWith("/") ||
            !(yield* checkOwner) ||
            ended ||
            !granted()
          )
            return close("revoked");
          process = spawn({ cwd: directory, cols: input.cols, rows: input.rows });
          listeners.push(
            process.onExit(() => {
              process = undefined;
              close("ended");
            }),
          );
          listeners.push(
            process.onData((data) => {
              if (ended || !process || !data.length) return;
              try {
                if (pending.length + data.length > 128 * 1024) return close("limit");
                process.pause();
                pending += data;
                pump();
              } catch {
                close("unavailable");
              }
            }),
          );
          if (!Queue.offerUnsafe(queue, { kind: "ready", sessionId })) return close("limit");
          pump();

          // Watch revocation independently of stream demand, even when xterm
          // isn't acknowledging any frames. A coalesced disable/re-enable mints
          // a different activation and must retire the old handle.
          yield* plugins.stream.pipe(
            Stream.runForEach(() =>
              Effect.sync(() => {
                if (!granted()) close("revoked");
              }),
            ),
            Effect.forkScoped(),
          );
          const healthy = Effect.gen(function* () {
            if (++idleTicks >= 7 || (awaiting && ++pendingTicks >= 4)) return close("limit");
            if (!granted() || !(yield* checkOwner) || (yield* here) !== directory) close("revoked");
          });
          yield* Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep("5 seconds");
              if (ended) return;
              yield* healthy.pipe(Effect.timeout("3 seconds"));
            }
          }).pipe(
            Effect.catchCause(() => Effect.sync(() => close("unavailable"))),
            Effect.forkScoped(),
          );
        });
        return start.pipe(
          Effect.timeout("5 seconds"),
          Effect.catchCause(() => Effect.sync(() => close("unavailable"))),
        );
      },
      { bufferSize: 3 },
    );
  };

  return {
    open,
    control: (input: BehaviorTerminalControl) =>
      (validControl(input) ? sessions.get(input.sessionId)?.apply(input) : undefined) ??
      Effect.succeed(false),
    disconnect: Effect.sync(() => {
      disconnected = true;
      for (const session of sessions.values()) session.close("ended");
    }),
  };
}
