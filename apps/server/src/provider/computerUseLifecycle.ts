import { randomUUID } from "node:crypto";
import { CODEX_MAX_CONCURRENT_SUBAGENTS, type ComputerUseReport } from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import type { CodexAppServerError } from "effect-codex-app-server/errors";
import type { V2McpServerToolCallParams } from "effect-codex-app-server/schema";

type EndEvent = "Stop" | "Interrupt" | "SubagentStop";
type Owner = {
  readonly threadId: string;
  readonly turnId: string;
  readonly rootThreadId: string;
  terminal: boolean;
  phase:
    | { readonly kind: "open"; calls: Set<string> | null }
    | { readonly kind: "cleaning" }
    | { readonly kind: "settled"; readonly failed: boolean; readonly reset: boolean };
};

// Unknown or excessive call identities keep the owner active until an exact
// terminal event. Never make a reset available on a guessed completion.
function callKey(item: unknown): string | null | undefined {
  if (
    !Predicate.isObject(item) ||
    item.type !== "mcpToolCall" ||
    item.server !== "cua_repl" ||
    // Cafe contributes an unscoped config entry. Plugin and executor
    // registrations can independently use the same server name.
    item.environmentId != null ||
    item.pluginId != null ||
    (item.tool !== "js" && item.tool !== "js_reset")
  )
    return;
  return typeof item.id === "string" && item.id.length > 0 && item.id.length <= 1024
    ? `${item.tool}:${item.id}`
    : null;
}

function canReset(owner: Owner) {
  return owner.terminal && owner.phase.kind === "settled" && !owner.phase.reset;
}

// Only construct for Cafe's own registration. Hosts supply admitted native
// events, never a restored transcript, model-authored marker or renderer IDs.
export function makeComputerUseLifecycle({
  platform,
  call,
  onChange,
}: {
  readonly platform: ComputerUseReport["platform"];
  readonly call: (
    params: V2McpServerToolCallParams,
  ) => Effect.Effect<{ readonly isError?: boolean | null }, CodexAppServerError>;
  readonly onChange?: () => void;
}) {
  const owners = new Map<string, Owner>();
  const running = new Map<string, Latch.Latch>();
  let revision = randomUUID();
  let activity = 0;
  let manual = false;
  let closed = false;
  let overflow = false;

  function changed() {
    revision = randomUUID();
    onChange?.();
  }

  function report(): ComputerUseReport {
    let active = false;
    let pending = false;
    let failed = overflow;
    let reset = false;
    for (const owner of owners.values()) {
      if (owner.phase.kind === "open") {
        active ||= owner.phase.calls?.size !== 0;
        pending = true;
      } else if (owner.phase.kind === "settled") {
        failed ||= owner.phase.failed;
        reset ||= canReset(owner);
      }
    }
    const busy = manual || running.size > 0;
    return {
      platform,
      revision,
      state: active
        ? "active"
        : busy
          ? "cleaning"
          : pending
            ? "pending"
            : failed
              ? "failed"
              : "idle",
      canClear: !closed && !overflow && !active && !busy && (pending || reset),
    };
  }

  function started(threadId: string, turnId: string, item: unknown, rootThreadId: string) {
    const id = callKey(item);
    if (closed || id === undefined) return;
    let owner = owners.get(threadId);
    if (owner?.turnId === turnId && owner.terminal) return;
    if (!owner && owners.size >= CODEX_MAX_CONCURRENT_SUBAGENTS + 1) {
      // Keep a bounded set of recent recovery targets, even when a long turn
      // spawns many successive batches of children. Never evict live work.
      const retired = [...owners.values()].find(
        (entry) => entry.terminal && entry.phase.kind === "settled",
      );
      if (!retired) {
        overflow = true;
        changed();
        return;
      }
      owners.delete(retired.threadId);
    }
    if (owner?.turnId !== turnId || owner.phase.kind !== "open") {
      owner = {
        threadId,
        turnId,
        rootThreadId,
        terminal: false,
        phase: { kind: "open", calls: new Set() },
      };
      owners.delete(threadId);
      owners.set(threadId, owner);
    }
    if (owner.phase.kind !== "open" || owner.phase.calls === null) return;
    if (id !== null && owner.phase.calls.has(id)) return;
    if (id === null || owner.phase.calls.size >= 64) owner.phase.calls = null;
    else owner.phase.calls.add(id);
    activity++;
    changed();
  }

  function completed(threadId: string, turnId: string, item: unknown) {
    const id = callKey(item);
    if (closed || !id) return;
    const owner = owners.get(threadId);
    if (owner?.turnId === turnId && owner.phase.kind === "open" && owner.phase.calls?.delete(id)) {
      changed();
    }
  }

  function dispatch(owner: Owner, event: EndEvent | "js_reset") {
    const { threadId, turnId, rootThreadId } = owner;
    const reset = event === "js_reset";
    // Sky's Mac handler matches SubagentStop by child identity, including
    // interrupted children. The Windows handler always matches the root
    // session ID. Both calls must still go to the original native thread.
    const params: V2McpServerToolCallParams = {
      threadId,
      server: "cua_repl",
      tool: reset ? "js_reset" : "turn_ended",
      arguments: reset
        ? {}
        : {
            hook_event_name: threadId === rootThreadId ? event : "SubagentStop",
            session_id: platform === "windows" ? rootThreadId : threadId,
            turn_id: turnId,
          },
    };
    const done = Latch.makeUnsafe();
    running.set(threadId, done);
    owner.phase = { kind: "cleaning" };
    changed();
    return Effect.suspend(() => call(params)).pipe(
      // Both Sky clients register a four-second hook. Allow one second for
      // app-server dispatch, then record uncertainty without replaying it.
      Effect.interruptible,
      Effect.timeout("5 seconds"),
      Effect.onExit((exit) => {
        const failed = !Exit.isSuccess(exit) || exit.value.isError === true;
        running.delete(threadId);
        done.openUnsafe();
        // A later tool call can already have installed a fresh owner.
        if (owners.get(threadId) === owner) owner.phase = { kind: "settled", failed, reset };
        changed();
        return failed ? Effect.logWarning("codex.computer-use.cleanup-failed") : Effect.void;
      }),
      Effect.catchCause(() => Effect.void),
      Effect.asVoid,
    );
  }

  const finish = (threadId: string, turnId: string, event: EndEvent) =>
    Effect.gen(function* () {
      const owner = owners.get(threadId);
      if (owner?.turnId !== turnId) return;
      if (!owner.terminal) {
        owner.terminal = true;
        // Normal turn completion publishes with dispatch. A prior manual
        // release needs a fresh revision when it becomes resettable.
        if (owner.phase.kind === "settled") changed();
      }
      const previous = running.get(threadId);
      if (previous) yield* previous.await;
      if (owners.get(threadId) === owner && owner.phase.kind === "open") {
        yield* dispatch(owner, event);
      }
    });

  // Native notifications share one serial reader, including unrelated child
  // turns. Reserve the exact terminal owner immediately, then wait for its
  // hook in the runtime scope. Close joins that same request via its latch.
  const finishIn = (scope: Scope.Scope, threadId: string, turnId: string, event: EndEvent) =>
    Effect.suspend(() => {
      const owner = owners.get(threadId);
      if (closed || owner?.turnId !== turnId || owner.terminal) return Effect.void;
      return finish(threadId, turnId, event).pipe(
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      );
    });

  const clear = (expected: string): Effect.Effect<ComputerUseReport | null> =>
    Effect.suspend(() => {
      if (revision !== expected || !report().canClear) return Effect.succeed(null);
      const entries = [...owners.values()];
      const pending = entries.filter((owner) => owner.phase.kind === "open");
      // An early release leaves REPL variables intact. Resetting them is a
      // separate, explicit one-shot action only after the turn has ended.
      const reset = pending.length === 0;
      const generation = activity;
      manual = true;
      changed();
      return Effect.forEach(
        reset ? entries.filter(canReset) : pending,
        (owner) =>
          Effect.suspend(() => {
            if (
              closed ||
              generation !== activity ||
              owners.get(owner.threadId) !== owner ||
              (reset ? !canReset(owner) : owner.phase.kind !== "open")
            )
              return Effect.void;
            return dispatch(owner, reset ? "js_reset" : "Stop");
          }),
        { concurrency: 4, discard: true },
      ).pipe(
        Effect.timeoutOption("6 seconds"),
        Effect.ensuring(
          Effect.sync(() => {
            manual = false;
            changed();
          }),
        ),
        Effect.map(report),
      );
    });

  const close = Effect.suspend(() => {
    if (closed) return Effect.void;
    closed = true;
    changed();
    return Effect.forEach(
      [...owners.values()],
      (owner) => finish(owner.threadId, owner.turnId, "Interrupt"),
      { concurrency: 4, discard: true },
    ).pipe(Effect.timeoutOption("6 seconds"), Effect.asVoid);
  });

  return { started, completed, finish, finishIn, close, report, clear };
}
