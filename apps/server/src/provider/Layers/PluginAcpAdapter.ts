import { createHash, randomUUID } from "node:crypto";
import type * as Path from "effect/Path";
import {
  EventId,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ChildProcessSpawner } from "effect/unstable/process";
import type * as AcpSchema from "effect-acp/schema";

import type { ApprovedDriver, ApprovedDriverRef } from "../ApprovedDriverCatalog.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
} from "../acp/AcpCoreRuntimeEvents.ts";
import {
  awaitDriverRetirement,
  connectPluginAcp,
  type PluginAcpPeer,
} from "../acp/PluginAcpPeer.ts";

const encodeIdentity = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeCursor = Schema.decodeUnknownOption(
  Schema.Struct({
    protocol: Schema.Literal("acp"),
    digest: Schema.String,
    identity: Schema.String,
    sessionId: Schema.String,
  }),
);
const clock = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const MAX_SESSIONS = 8;
const DELTA_BACKLOG = 64;

interface ActiveTurn {
  readonly id: TurnId;
  readonly itemId: string;
  readonly settled: Deferred.Deferred<void>;
  admitted: boolean;
  cancelled: boolean;
  hasText: boolean;
  sequence: number;
}

interface Owner {
  readonly scope: Scope.Closeable;
  readonly peer: PluginAcpPeer;
  readonly approved: ApprovedDriver;
  readonly sessionId: string;
  readonly closed: Deferred.Deferred<void>;
  readonly lock: Semaphore.Semaphore;
  setup: Pick<AcpSchema.NewSessionResponse, "models" | "configOptions">;
  session: ProviderSession;
  turn: ActiveTurn | undefined;
  retiring: boolean;
}

export const makePluginAcpAdapter = Effect.fn("makePluginAcpAdapter")(function* (options: {
  readonly provider: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly accountGeneration: string;
  readonly current: ApprovedDriverRef;
  readonly enabled: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly paths: Path.Path;
  readonly onFailure: (approved: ApprovedDriver) => Effect.Effect<void>;
}) {
  const { provider, instanceId, current } = options;
  const lifetime = yield* Scope.Scope;
  // Reserve a session's complete control sequence (two starts, turn start,
  // item start/end, turn completion, exit) plus one in-flight reader per
  // owner. A slow consumer may backpressure text but never trap Stop or
  // revocation inside uninterruptible resource cleanup.
  const events = yield* PubSub.bounded<ProviderRuntimeEvent>(DELTA_BACKLOG + MAX_SESSIONS * 8);
  const congested = () => PubSub.sizeUnsafe(events) >= DELTA_BACKLOG;
  const sessions = new Map<ThreadId, Owner>();
  const openings = new Map<ThreadId, Scope.Closeable>();
  const latest = () => SubscriptionRef.getUnsafe(current);
  const valid = (ctx: Owner) =>
    !ctx.retiring &&
    sessions.get(ctx.session.threadId) === ctx &&
    ctx.scope.state._tag !== "Closed" &&
    lifetime.state._tag !== "Closed";
  const invalid = (operation: string, issue: string) =>
    new ProviderAdapterValidationError({ provider, operation, issue });
  const unsupported = (operation: string) =>
    Effect.fail(invalid(operation, "This operation is unavailable for external ACP drivers."));
  const stamp = Effect.gen(function* () {
    return { eventId: EventId.make(randomUUID()), createdAt: yield* clock };
  });
  const emit = (ctx: Owner, event: ProviderRuntimeEvent) =>
    PubSub.publish(events, {
      ...event,
      providerInstanceId: instanceId,
      ...(ctx.session.subagentRuntimeId
        ? { subagentRuntimeId: ctx.session.subagentRuntimeId }
        : {}),
    }).pipe(Effect.asVoid);
  const requireOwner = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const owner = sessions.get(threadId);
      return owner && valid(owner)
        ? Effect.succeed(owner)
        : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider, threadId }));
    });

  const finish = (ctx: Owner, turn: ActiveTurn, state: "completed" | "cancelled" | "failed") =>
    Effect.gen(function* () {
      if (ctx.turn !== turn) return;
      ctx.turn = undefined;
      const { threadId } = ctx.session;
      ctx.session = {
        ...ctx.session,
        status: state === "failed" ? "error" : "ready",
        activeTurnId: undefined,
        updatedAt: yield* clock,
      };
      if (turn.hasText) {
        yield* emit(
          ctx,
          makeAcpAssistantItemEvent({
            stamp: yield* stamp,
            provider,
            threadId,
            turnId: turn.id,
            itemId: turn.itemId,
            lifecycle: "item.completed",
          }),
        );
      }
      if (turn.admitted)
        yield* emit(ctx, {
          type: "turn.completed",
          ...(yield* stamp),
          provider,
          threadId,
          turnId: turn.id,
          payload: {
            state,
            resumeCursor: ctx.session.resumeCursor,
            ...(state === "failed" ? { errorMessage: "The external ACP provider failed." } : {}),
          },
        });
      yield* Deferred.succeed(turn.settled, undefined);
    });

  // All calls hold the exact owner's lock. A late exit, duplicate prompt reply
  // or delayed cancellation cannot close or settle a replacement session.
  const close = (ctx: Owner, reason: "exit" | "stop" | "revoked" | "drained") =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (ctx.retiring) return;
        ctx.retiring = true;
        const { threadId } = ctx.session;
        yield* Scope.close(ctx.scope, Exit.void);
        if (ctx.turn)
          yield* finish(
            ctx,
            ctx.turn,
            reason === "exit" && !ctx.turn.cancelled ? "failed" : "cancelled",
          );
        if (sessions.get(threadId) === ctx) sessions.delete(threadId);
        yield* Deferred.succeed(ctx.closed, undefined);
        yield* emit(ctx, {
          type: "session.exited",
          ...(yield* stamp),
          provider,
          threadId,
          payload:
            reason === "exit"
              ? {
                  exitKind: "error",
                  recoverable: true,
                  reason: "The external ACP provider disconnected.",
                }
              : reason === "revoked"
                ? { exitKind: "graceful", reason: "The external provider was disabled or removed." }
                : { exitKind: "graceful" },
        });
        if (reason === "exit") yield* options.onFailure(ctx.approved);
      }),
    );
  const stop = (ctx: Owner) => ctx.lock.withPermits(1)(close(ctx, "stop"));
  const stopAll = () =>
    Effect.gen(function* () {
      yield* Effect.forEach([...openings.values()], (scope) => Scope.close(scope, Exit.void), {
        discard: true,
        concurrency: 4,
      });
      yield* Effect.forEach([...sessions.values()], stop, { discard: true, concurrency: 4 });
    });
  yield* Effect.addFinalizer(() => PubSub.shutdown(events));
  yield* Effect.addFinalizer(stopAll);
  yield* SubscriptionRef.changes(current).pipe(
    Stream.runForEach(() =>
      Effect.forEach(
        [...sessions.values()],
        (ctx) =>
          ctx.lock.withPermits(1)(
            Effect.gen(function* () {
              if (!latest()) yield* close(ctx, "revoked");
              else if (latest() !== ctx.approved && !ctx.turn) yield* close(ctx, "drained");
            }),
          ),
        { discard: true, concurrency: 4 },
      ),
    ),
    Effect.forkScoped,
  );

  const onUpdate = (ctx: Owner | undefined, notification: AcpSchema.SessionNotification) =>
    Effect.gen(function* () {
      const turn = ctx?.turn;
      if (
        !ctx ||
        !valid(ctx) ||
        !latest() ||
        !turn?.admitted ||
        turn.cancelled ||
        notification.sessionId !== ctx.sessionId
      )
        return;
      const { update } = notification;
      // Standard ACP has ordered chunks, not stable delta IDs. Providers may
      // additionally echo our turn and number their deltas to fence replays.
      // Equal text is not a duplicate, even within the same message.
      if (
        update.sessionUpdate !== "agent_message_chunk" &&
        update.sessionUpdate !== "agent_thought_chunk"
      )
        return;
      if (update.content.type !== "text" || !update.content.text) return;
      const correlation = notification._meta?.["cafe/turn"];
      const sequence = notification._meta?.["cafe/sequence"];
      if (correlation !== undefined && correlation !== turn.id) return;
      if (sequence !== undefined) {
        if (
          correlation !== turn.id ||
          typeof sequence !== "number" ||
          !Number.isSafeInteger(sequence) ||
          sequence <= turn.sequence
        )
          return;
        turn.sequence = sequence;
      }
      const { threadId } = ctx.session;
      const assistant = update.sessionUpdate === "agent_message_chunk";
      // Pause the sole stdio reader for this owner. Only a saturated bus
      // incurs a timer. A retiring scope interrupts this wait immediately.
      while (congested()) {
        if (ctx.turn !== turn || turn.cancelled || !valid(ctx) || !latest()) return;
        yield* Effect.sleep("10 millis");
      }
      if (assistant && !turn.hasText) {
        turn.hasText = true;
        yield* emit(
          ctx,
          makeAcpAssistantItemEvent({
            stamp: yield* stamp,
            provider,
            threadId,
            turnId: turn.id,
            itemId: turn.itemId,
            lifecycle: "item.started",
          }),
        );
      }
      if (ctx.turn !== turn || !valid(ctx) || !latest()) return;
      yield* emit(
        ctx,
        makeAcpContentDeltaEvent({
          stamp: yield* stamp,
          provider,
          threadId,
          turnId: turn.id,
          ...(assistant ? { itemId: turn.itemId } : {}),
          streamKind: assistant ? "assistant_text" : "reasoning_text",
          text: update.content.text,
          rawPayload: undefined,
        }),
      );
    });

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
      liveSteer: "unsupported",
      threadGoals: "unsupported",
      conversationRollback: "unsupported",
      sessionFork: "unsupported",
    },
    startSession: (input) =>
      Effect.gen(function* () {
        const { threadId, cwd, modelSelection: selection } = input;
        const approved = latest();
        if (
          !options.enabled ||
          !approved ||
          lifetime.state._tag === "Closed" ||
          input.providerInstanceId !== instanceId ||
          (input.provider && input.provider !== provider) ||
          !cwd ||
          !options.paths.isAbsolute(cwd) ||
          input.additionalDirectories?.length ||
          !selection ||
          selection.instanceId !== instanceId ||
          selection.options?.length ||
          !approved.driver.models.some((m) => m.id === selection.model) ||
          input.runtimeMode !== "full-access" ||
          (input.interactionMode && input.interactionMode !== "default") ||
          input.approvalPolicy ||
          input.sandboxMode ||
          input.maxConcurrentSubagents != null
        ) {
          return yield* invalid(
            "startSession",
            "The external driver, account, workspace, model or policy is unavailable.",
          );
        }
        const identity = createHash("sha256")
          .update(
            encodeIdentity([
              approved.pluginId,
              provider,
              instanceId,
              options.accountGeneration,
              threadId,
              cwd,
            ]),
          )
          .digest("hex");
        const resume = Option.getOrUndefined(decodeCursor(input.resumeCursor));
        if (
          input.resumeCursor != null &&
          (!resume || resume.identity !== identity || resume.digest !== approved.digest)
        ) {
          return yield* invalid(
            "startSession",
            "This history needs its original provider account, workspace and approved revision.",
          );
        }
        if (
          sessions.has(threadId) ||
          openings.has(threadId) ||
          sessions.size + openings.size >= MAX_SESSIONS ||
          congested()
        ) {
          return yield* invalid(
            "startSession",
            "The external provider is busy. Close an idle session and retry.",
          );
        }
        const scope = Scope.makeUnsafe();
        openings.set(threadId, scope);
        let ctx: Owner | undefined;
        return yield* Effect.gen(function* () {
          const stopped = yield* Deferred.make<void>();
          yield* Scope.addFinalizer(scope, Deferred.succeed(stopped, undefined));
          const isCurrent = () =>
            latest() === approved &&
            lifetime.state._tag !== "Closed" &&
            scope.state._tag !== "Closed";
          const { peer, sessionId, setup } = yield* Effect.gen(function* () {
            const peer = yield* connectPluginAcp({
              approved,
              isCurrent,
              env: options.env,
              spawner: options.spawner,
              paths: options.paths,
              cwd,
              onUpdate: (notification) => onUpdate(ctx, notification),
            });
            const opened = yield* peer.open(cwd, resume?.sessionId);
            const setup = yield* peer.select(opened.sessionId, opened, selection.model, "open");
            return { peer, sessionId: opened.sessionId, setup };
          }).pipe(
            Scope.provide(scope),
            Effect.raceFirst(
              awaitDriverRetirement(current, approved).pipe(Effect.andThen(Effect.fail("revoked"))),
            ),
            Effect.raceFirst(Deferred.await(stopped).pipe(Effect.andThen(Effect.fail("stopped")))),
            Effect.timeout("15 seconds"),
            Effect.tapError(() => (isCurrent() ? options.onFailure(approved) : Effect.void)),
            Effect.mapError(() =>
              invalid(
                "startSession",
                "Could not verify the external ACP protocol, session and exact model.",
              ),
            ),
          );
          if (
            latest() !== approved ||
            !(yield* approved.admitted) ||
            (yield* peer.hasExited) ||
            lifetime.state._tag === "Closed" ||
            scope.state._tag === "Closed" ||
            [...sessions.values()].some((owner) => owner.sessionId === sessionId)
          ) {
            return yield* invalid(
              "startSession",
              "The session identity or native grant changed while opening.",
            );
          }
          const now = yield* clock;
          const session: ProviderSession = {
            provider,
            providerInstanceId: instanceId,
            threadId,
            cwd,
            status: "ready",
            runtimeMode: input.runtimeMode,
            interactionMode: "default",
            subagentRuntimeId: SubagentRuntimeId.make(randomUUID()),
            model: selection.model,
            modelSelection: selection,
            resumeCursor: { protocol: "acp", identity, digest: approved.digest, sessionId },
            createdAt: now,
            updatedAt: now,
          };
          const owner: Owner = {
            session,
            scope,
            peer,
            approved,
            sessionId,
            setup,
            lock: Semaphore.makeUnsafe(1),
            closed: Deferred.makeUnsafe(),
            retiring: false,
            turn: undefined,
          };
          if (owner.scope.state._tag === "Closed" || latest() !== approved)
            return yield* invalid("startSession", "The external provider was retired.");
          ctx = owner;
          sessions.set(threadId, owner);
          yield* emit(owner, {
            type: "session.started",
            ...(yield* stamp),
            provider,
            threadId,
            payload: { resume: { resumed: !!resume } },
          });
          yield* emit(owner, {
            type: "thread.started",
            ...(yield* stamp),
            provider,
            threadId,
            payload: { providerThreadId: sessionId },
          });
          yield* peer.awaitExit.pipe(
            Effect.andThen(owner.lock.withPermits(1)(close(owner, "exit"))),
            Effect.raceFirst(Deferred.await(owner.closed)),
            Effect.forkIn(lifetime),
          );
          return session;
        }).pipe(
          Effect.onError(() => (ctx ? stop(ctx) : Scope.close(scope, Exit.void))),
          Effect.ensuring(
            Effect.sync(() => {
              openings.delete(threadId);
            }),
          ),
        );
      }),
    sendTurn: (input) =>
      Effect.gen(function* () {
        const { threadId, input: text } = input;
        const ctx = yield* requireOwner(threadId);
        if (
          !text?.trim() ||
          Buffer.byteLength(text) > 1024 * 1024 ||
          input.attachments?.length ||
          input.axiomCommand ||
          input.axiomMcpRevision !== undefined ||
          input.axiomWebEnabled ||
          input.deliveryPriority ||
          (input.interactionMode && input.interactionMode !== "default")
        ) {
          return yield* invalid(
            "sendTurn",
            "This external provider accepts text only, up to one MiB.",
          );
        }
        return yield* ctx.lock.withPermits(1)(
          Effect.gen(function* () {
            const selection = input.modelSelection ?? ctx.session.modelSelection;
            if (
              !valid(ctx) ||
              ctx.turn ||
              congested() ||
              latest() !== ctx.approved ||
              !selection ||
              selection.instanceId !== instanceId ||
              selection.options?.length ||
              !ctx.approved.driver.models.some((model) => model.id === selection.model) ||
              !(yield* ctx.approved.admitted)
            ) {
              return yield* invalid(
                "sendTurn",
                "The original idle session and approved driver are required.",
              );
            }
            ctx.setup = yield* ctx.peer
              .select(ctx.sessionId, ctx.setup, selection.model, "prompt")
              .pipe(
                Effect.timeout("5 seconds"),
                // A timeout or invalid confirmation may follow a successful native
                // switch. Never resume dispatch against an ambiguous model.
                Effect.onError(() => close(ctx, "exit")),
                Effect.mapError(() =>
                  invalid("sendTurn", "The external provider did not confirm the requested model."),
                ),
              );
            const turn: ActiveTurn = {
              id: TurnId.make(randomUUID()),
              itemId: randomUUID(),
              settled: Deferred.makeUnsafe(),
              hasText: false,
              sequence: 0,
              admitted: false,
              cancelled: false,
            };
            const submitted = yield* Deferred.make<boolean>();
            const submit = Effect.gen(function* () {
              if (!(yield* ctx.approved.admitted)) return yield* Effect.fail("revoked");
              return yield* ctx.peer.prompt(ctx.sessionId, text, turn.id, {
                isCurrent: () =>
                  valid(ctx) && latest() === ctx.approved && ctx.turn === turn && !turn.cancelled,
                onQueued: () =>
                  Effect.gen(function* () {
                    turn.admitted = true;
                    ctx.session = {
                      ...ctx.session,
                      status: "running",
                      model: selection.model,
                      modelSelection: selection,
                      activeTurnId: turn.id,
                      updatedAt: yield* clock,
                    };
                    yield* emit(ctx, {
                      type: "turn.started",
                      ...(yield* stamp),
                      provider,
                      threadId,
                      turnId: turn.id,
                      payload: { model: selection.model },
                    });
                    yield* Deferred.succeed(submitted, true);
                  }),
              });
            });
            ctx.turn = turn;
            // Only submission has a deadline. A healthy prompt can remain active
            // for days. Stop cancels this exact session or retires its child.
            yield* submit.pipe(
              Effect.exit,
              Effect.tap(() => Deferred.succeed(submitted, false)),
              Effect.flatMap((result) =>
                ctx.lock.withPermits(1)(
                  Effect.gen(function* () {
                    if (!valid(ctx) || ctx.turn !== turn) return;
                    if (
                      Exit.isFailure(result) ||
                      (result.value.userMessageId != null && result.value.userMessageId !== turn.id)
                    ) {
                      yield* close(ctx, "exit");
                      return;
                    }
                    const reason = result.value.stopReason;
                    yield* finish(
                      ctx,
                      turn,
                      turn.cancelled || reason === "cancelled"
                        ? "cancelled"
                        : reason === "end_turn"
                          ? "completed"
                          : "failed",
                    );
                    if (latest() !== ctx.approved) yield* close(ctx, "drained");
                  }),
                ),
              ),
              Effect.raceFirst(Deferred.await(ctx.closed)),
              Effect.forkIn(lifetime),
            );
            const queued = yield* Deferred.await(submitted).pipe(Effect.timeoutOption("5 seconds"));
            if (!Option.getOrElse(queued, () => false)) {
              yield* close(ctx, "stop");
              return yield* invalid(
                "sendTurn",
                "The external provider did not accept this prompt.",
              );
            }
            return { threadId, turnId: turn.id, resumeCursor: ctx.session.resumeCursor };
          }),
        );
      }),
    interruptTurn: (threadId, expected) =>
      Effect.gen(function* () {
        const ctx = yield* requireOwner(threadId);
        const turn = ctx.turn;
        if (!turn || (expected && expected !== turn.id))
          return yield* invalid("interruptTurn", "The active turn changed.");
        turn.cancelled = true;
        yield* ctx.peer.cancel(ctx.sessionId).pipe(
          Effect.andThen(Deferred.await(turn.settled)),
          Effect.timeout("2 seconds"),
          Effect.catch(() =>
            ctx.lock.withPermits(1)(
              Effect.suspend(() => (ctx.turn === turn ? close(ctx, "stop") : Effect.void)),
            ),
          ),
        );
      }),
    stopSession: (threadId) =>
      Effect.suspend(() => {
        const ctx = sessions.get(threadId);
        const starting = openings.get(threadId);
        return ctx ? stop(ctx) : starting ? Scope.close(starting, Exit.void) : Effect.void;
      }),
    stopAll,
    listSessions: () =>
      Effect.sync(() => [...sessions.values()].filter(valid).map(({ session }) => session)),
    getSession: (threadId) =>
      requireOwner(threadId).pipe(
        Effect.map((ctx) => ctx.session),
        Effect.option,
      ),
    hasSession: (threadId) => requireOwner(threadId).pipe(Effect.isSuccess),
    readThread: () => unsupported("readThread"),
    rollbackThread: () => unsupported("rollbackThread"),
    steerTurn: () => unsupported("steerTurn"),
    respondToRequest: () => unsupported("respondToRequest"),
    respondToUserInput: () => unsupported("respondToUserInput"),
    streamEvents: Stream.fromPubSub(events),
  };
  return adapter;
});
