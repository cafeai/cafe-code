import { createHmac, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type BehaviorInvocation,
  type BehaviorInvocationResult,
  type BehaviorLiveView,
  type BehaviorPlugin,
  type BehaviorTarget,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { withWriteTransaction } from "../persistence/sqliteTransaction.ts";
import { type CollectionInput, emptyCollection, reduceCollection } from "./collections.ts";
import type { ReviewedPackage } from "./package.ts";
import { behaviorStore, observesTurns, type RuntimeState } from "./runtimeStore.ts";
import { runBehaviorModule } from "./wasm.ts";

export type Installed = ReviewedPackage & { readonly activationId: string | null };
interface Actor {
  readonly target: BehaviorTarget;
  readonly plugin: BehaviorPlugin;
  readonly module: Uint8Array | undefined;
  readonly stop: AbortController;
  readonly lock: Semaphore.Semaphore;
  readonly changes: PubSub.PubSub<void>;
  scheduled: boolean;
  again: boolean;
}
const programError = { kind: "error", reason: "program" } as const;
const run = (bytes: Uint8Array, state: string, input: unknown, stop?: AbortSignal) =>
  Effect.tryPromise({
    try: (signal) =>
      runBehaviorModule(bytes, { state, input }, stop ? AbortSignal.any([stop, signal]) : signal),
    catch: () => programError,
  });

const encodeKeys = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
function opaque(salt: string, input: CollectionInput) {
  if (input.type === "gap" || input.type === "command") return input;
  // Give a program stable identities inside its own installation only.
  // Even an author who knows a thread ID cannot compute its token offline.
  const token = (...keys: string[]) =>
    createHmac("sha256", salt).update(encodeKeys(keys)).digest("hex");
  return { ...input, threadId: token(input.threadId), turnId: token(input.threadId, input.turnId) };
}

export const makeBehaviorRuntime = (sql: SqlClient.SqlClient, generation: () => number) =>
  Effect.gen(function* () {
    const store = behaviorStore(sql, generation);
    const actors = new Map<string, Actor>();
    const wakes = yield* Queue.sliding<void>(1);
    const wake = () => {
      if (actors.size) Queue.offerUnsafe(wakes, undefined);
    };
    const resolve = (target: BehaviorTarget) => {
      const actor = actors.get(target.id);
      return actor?.target.digest === target.digest &&
        actor.target.activationId === target.activationId
        ? actor
        : undefined;
    };

    // Executed after approval, before the registry's writer transaction. If a
    // concurrent action wins while migrating, activate's state CAS rolls the
    // entire replacement back, including the archive and generation.
    const prepare = (item: Installed, previous: Installed | undefined) =>
      Effect.gen(function* () {
        const { plugin, digest } = item.revision;
        if (!plugin.collections && !plugin.program) return store.activate(plugin, undefined, false);
        const prior = yield* store.load(plugin);
        const retiring = previous?.activationId ? actors.get(plugin.id)?.stop.signal : undefined;
        const continuing = Boolean(previous?.activationId && prior);
        const atHead = !continuing || !previous || !observesTurns(previous.revision.plugin);
        const gap = Boolean(prior && (atHead || prior.pendingGap) && observesTurns(plugin));
        const collections = new Map(
          (plugin.collections ?? []).map((rule) => {
            const saved = prior?.collections.get(rule.id) ?? emptyCollection;
            return [rule.id, gap ? { ...saved, rows: [] } : saved] as const;
          }),
        );
        let program: RuntimeState["program"] = { state: "", view: [] };
        if (plugin.program && item.module) {
          if (prior?.programVersion) {
            if (prior.programVersion > plugin.program.stateVersion)
              return yield* Effect.fail(programError);
            program =
              prior.digest === digest
                ? prior.program
                : yield* run(
                    item.module,
                    prior.program.state,
                    { type: "migrate", fromVersion: prior.programVersion },
                    retiring,
                  );
            if (gap && plugin.program.events.length) {
              program = yield* run(
                item.module,
                program.state,
                { type: "gap", sequence: yield* store.head },
                retiring,
              );
            }
          } else {
            program = yield* run(item.module, "", { type: "initialize" }, retiring);
          }
        }
        return store.activate(
          plugin,
          {
            digest,
            collections,
            version: prior?.version ?? 0,
            pendingGap: false,
            cursor: prior?.cursor ?? 0,
            gaps: (prior?.gaps ?? 0) + Number(gap),
            salt: prior?.salt ?? randomUUID(),
            programVersion: plugin.program?.stateVersion ?? null,
            program,
            halted: false,
          },
          atHead,
        );
      });

    const reconcile = (installed: ReadonlyMap<string, Installed>) =>
      Effect.gen(function* () {
        for (const [id, actor] of actors) {
          if (installed.get(id)?.activationId === actor.target.activationId) continue;
          actors.delete(id);
          actor.stop.abort();
          yield* PubSub.publish(actor.changes, undefined);
        }
        for (const [
          id,
          {
            activationId,
            module,
            revision: { digest, plugin },
          },
        ] of installed) {
          if (!activationId || actors.has(id) || (!plugin.program && !plugin.collections)) continue;
          const changes = yield* PubSub.sliding<void>({ capacity: 1, replay: 1 });
          yield* PubSub.publish(changes, undefined);
          actors.set(id, {
            target: { id, activationId, digest },
            module,
            plugin,
            changes,
            stop: new AbortController(),
            lock: Semaphore.makeUnsafe(1),
            scheduled: false,
            again: false,
          });
        }
        // Wake even on last removal, so the timer goes dormant immediately.
        Queue.offerUnsafe(wakes, undefined);
      });

    const read = (
      target: BehaviorTarget,
      authorized: Effect.Effect<boolean>,
    ): Effect.Effect<BehaviorLiveView | null> =>
      Effect.gen(function* () {
        const actor = resolve(target);
        if (!actor || !(yield* authorized)) return null;
        const result = yield* store.view(actor.plugin, target);
        return resolve(target) === actor && (yield* authorized) ? result : null;
      }).pipe(Effect.orElseSucceed(() => null));

    const watch = (target: BehaviorTarget, authorized: Effect.Effect<boolean>) =>
      Stream.suspend(() => {
        const actor = resolve(target);
        const live = actor
          ? Stream.fromPubSub(actor.changes).pipe(
              Stream.mapEffect(() => read(target, authorized)),
              Stream.changesWith((left: BehaviorLiveView | null, right: BehaviorLiveView | null) =>
                isDeepStrictEqual(left, right),
              ),
              Stream.takeUntil((view) => view === null),
            )
          : Stream.make(null);
        // The RPC client reconnects completed subscriptions. An expired
        // activation must remain inert until the client releases its handle.
        return Stream.concat(live, Stream.never);
      });

    const save = (
      actor: Actor,
      state: RuntimeState,
      rewriteRows: boolean,
      authorized = Effect.succeed(true),
      dismiss?: Extract<BehaviorInvocation, { kind: "dismiss" }>,
    ) => {
      const write = store.save(actor.plugin, state, false, rewriteRows);
      return withWriteTransaction(
        sql,
        Effect.gen(function* () {
          if (!(yield* authorized)) return "forbidden" as const;
          if (resolve(actor.target) !== actor) return "changed" as const;
          if (dismiss) {
            const rows = yield* store.visible(actor.target.id);
            if (
              !rows.some(
                (row) =>
                  row.collectionId === dismiss.collectionId &&
                  row.threadId === dismiss.threadId &&
                  row.sequence === dismiss.rowSequence,
              )
            )
              return "changed" as const;
          }
          return (yield* write) ? ("ok" as const) : ("changed" as const);
        }),
      ).pipe(
        Effect.tap((result) =>
          result === "ok" ? PubSub.publish(actor.changes, undefined) : Effect.void,
        ),
        Effect.uninterruptible,
      );
    };

    const invoke = (
      input: BehaviorInvocation,
      authorized: Effect.Effect<boolean>,
    ): Effect.Effect<BehaviorInvocationResult> =>
      Effect.gen(function* () {
        if (!(yield* authorized)) return "forbidden" as const;
        const actor = resolve(input);
        if (!actor) return "changed" as const;
        const { plugin, module } = actor;
        const result = yield* Effect.gen(function* () {
          const state = yield* store.load(plugin, input);
          if (!state || ("version" in input && input.version !== state.version))
            return "changed" as const;
          if (input.kind === "retry") {
            if (!state.halted) return "changed" as const;
            const saved = yield* save(actor, { ...state, halted: false }, false, authorized);
            if (saved === "ok") wake();
            return saved;
          }
          if (state.halted) return "failed" as const;
          if (state.pendingGap) return "busy" as const;
          if (input.kind === "invoke") {
            if (
              !module ||
              !plugin.commands.some(
                (cmd) => cmd.id === input.commandId && cmd.action.kind === "invoke",
              )
            )
              return "forbidden" as const;
            const program = yield* run(
              module,
              state.program.state,
              { type: "command", id: input.commandId },
              actor.stop.signal,
            );
            return yield* save(actor, { ...state, program }, false, authorized);
          }
          const rule = plugin.collections?.find((c) => c.id === input.collectionId);
          const current = state.collections.get(input.collectionId);
          const row = current?.rows.find(
            (r) => r.threadId === input.threadId && r.sequence === input.rowSequence,
          );
          if (!rule || !current || !row) return "changed" as const;
          const collections = new Map(state.collections);
          collections.set(
            rule.id,
            reduceCollection(rule, current, {
              type: "command",
              id: rule.dismiss,
              threadId: row.threadId,
              turnId: row.turnId,
              rowSequence: row.sequence,
            }),
          );
          return yield* save(actor, { ...state, collections }, true, authorized, input);
        }).pipe(actor.lock.withPermitsIfAvailable(1));
        return Option.getOrElse(result, () => "busy" as const);
      }).pipe(Effect.orElseSucceed(() => "failed" as const));

    const step = (actor: Actor) =>
      Effect.gen(function* () {
        const { plugin, target, module } = actor;
        if (resolve(target) !== actor || !observesTurns(plugin)) return false;
        const state = yield* store.load(plugin, target);
        if (!state || state.halted) return false;
        // Commit program events individually. A trap on input n must leave the
        // successful prefix at n-1 intact. Pure collection steps can be batched.
        const { inputs, end } = state.pendingGap
          ? { inputs: [{ type: "gap", sequence: state.cursor } as const], end: yield* store.head }
          : yield* store.page(state.cursor, module ? 1 : 32);
        if (!state.pendingGap && state.cursor >= end) return false;
        const collections = new Map(state.collections);
        let { cursor, gaps, program } = state;
        for (const input of inputs) {
          if (input.type === "command") continue;
          if (
            module &&
            plugin.program?.events.length &&
            (input.type === "gap" || plugin.program.events.includes(input.type))
          ) {
            const attempt = run(
              module,
              program.state,
              opaque(state.salt, input),
              actor.stop.signal,
            );
            const result = yield* attempt.pipe(
              Effect.catch(() =>
                actor.stop.signal.aborted
                  ? Effect.fail(programError)
                  : Effect.sleep(100).pipe(Effect.andThen(attempt)),
              ),
              Effect.option,
            );
            if (Option.isNone(result)) {
              if (!actor.stop.signal.aborted) yield* save(actor, { ...state, halted: true }, false);
              return false;
            }
            program = result.value;
          }
          for (const rule of plugin.collections ?? []) {
            collections.set(
              rule.id,
              reduceCollection(rule, collections.get(rule.id) ?? emptyCollection, input),
            );
          }
          cursor = input.sequence;
          if (input.type === "gap") gaps++;
        }
        if (!inputs.length) cursor = end; // only deleted references remain
        const result = yield* save(
          actor,
          { ...state, collections, cursor, gaps, program, pendingGap: false },
          Boolean(plugin.collections),
        );
        return result === "ok" && cursor < end;
      }).pipe(
        actor.lock.withPermits(1),
        Effect.catch(() =>
          Effect.logWarning("Behavior delivery deferred after a storage error.").pipe(
            Effect.as(false),
          ),
        ),
      );

    const drain = (actor: Actor) =>
      Effect.gen(function* () {
        do {
          actor.again = false;
          const more = yield* step(actor);
          if (!more && !actor.again) break;
          yield* Effect.yieldNow;
        } while (!actor.stop.signal.aborted);
        // A checkpoint, archive, reaper or tombstone may affect visible rows
        // without producing a new feed entry.
        if (actor.plugin.collections) yield* PubSub.publish(actor.changes, undefined);
      });

    const pump = Effect.suspend(() =>
      Effect.forEach([...actors.values()], drain, { concurrency: 4, discard: true }),
    );
    const serve = Effect.scoped(
      Effect.forever(
        Effect.gen(function* () {
          // At most one scheduled fiber per active plugin. A slow worker never
          // holds up another plugin, a dispatch, or the revocation path.
          if (Array.from(actors.values()).some((actor) => observesTurns(actor.plugin))) {
            yield* Queue.take(wakes).pipe(Effect.timeoutOption(5000));
          } else yield* Queue.take(wakes);
          // One indexed watermark read covers every plugin on an idle server.
          // Re-resolve corrected outcomes only for visible, subscribed lists.
          if (!actors.size) return;
          const pending = yield* store.pending.pipe(Effect.orElseSucceed(() => new Set<string>()));
          for (const actor of actors.values()) {
            if (!observesTurns(actor.plugin)) continue;
            if (!pending.has(actor.target.id)) {
              if (actor.plugin.collections) yield* PubSub.publish(actor.changes, undefined);
              continue;
            }
            if (actor.scheduled) {
              actor.again = true;
              continue;
            }
            actor.scheduled = true;
            yield* Effect.forkScoped(
              drain(actor).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    actor.scheduled = false;
                  }),
                ),
              ),
            );
          }
        }),
      ),
    );
    return { reconcile, prepare, read, watch, invoke, wake, pump, serve };
  });
