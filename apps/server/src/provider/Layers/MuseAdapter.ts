import {
  EventId,
  SubagentRuntimeId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ThreadId,
  type ProviderRuntimeEventBase,
} from "@cafecode/contracts";
import {
  containsCafeSecrets,
  hasCafeSecretReference,
  mapCafeSecretAnswerTexts,
} from "@cafecode/shared/cafeSecrets";
import { randomUUID } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../../config.ts";
import {
  readManagementSessionBroker,
  type ManagementSessionBroker,
} from "../../mcp/sessionRuntime.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { makeSessionLock } from "../sessionLock.ts";
import { holdMuseAccount } from "../muse/accountGuard.ts";
import {
  isMuseUsageObservation,
  makeMuseAccount,
  selectMuseModel,
  type MuseCatalog,
} from "../muse/account.ts";
import { makeMuseTurnProjection, type MuseTurnProjection } from "../muse/events.ts";
import { makeMuseLogin } from "../muse/login.ts";
import { prepareMuseInput } from "../muse/prompt.ts";
import {
  MUSE,
  bindMuseSession,
  canonicalMuseRoots,
  effortFor,
  fullPermission,
  invalid,
  readMuseIdle,
  readMuseSteerTarget,
  type MuseAdapterOptions,
  type MuseBinding,
  type MuseAccount,
} from "../muse/session.ts";
import { makeMuseSteering, type MuseSteering, type MuseSteerReceipt } from "../muse/steering.ts";
import {
  openMuseHost,
  museCommandId,
  MuseTransportError,
  type MuseFrame,
} from "../muse/transport.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;
interface Owner {
  readonly scope: Scope.Closeable;
  readonly binding: MuseBinding;
  readonly runtimeId: SubagentRuntimeId;
  readonly account: MuseAccount;
  readonly catalog: MuseCatalog;
  readonly base: () => ProviderRuntimeEventBase;
  readonly revoked: () => boolean;
  session: ProviderSession;
  projection: MuseTurnProjection | undefined;
  finished: Deferred.Deferred<void> | undefined;
  steering: MuseSteering | undefined;
  lastCompleted: TurnId | undefined;
  continuation: Deferred.Deferred<void> | undefined;
}
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const time = () => DateTime.formatIso(DateTime.nowUnsafe());
const requestError = (method: string, detail: string) =>
  new ProviderAdapterRequestError({ provider: MUSE, method, detail });
const nativeError = (method: string) => (cause: { readonly message: string }) =>
  cause instanceof ProviderAdapterValidationError || cause instanceof ProviderAdapterProcessError
    ? cause
    : requestError(method, cause.message);
const ownerLost =
  "The Muse session ended or its subscription, model or permissions changed. Check its status before continuing.";
const uncertain = "Muse did not confirm the command. Check the conversation before trying again.";
const hasAck = (raw: unknown, id: string): raw is Record<string, unknown> =>
  isRecord(raw) && raw.commandId === id && raw.status === "accepted";

// Only this local, pre-write refusal can return a message to the queue.
// Neither an MSP rejection nor an ambiguous ACK grants a second attempt.
const notAdmitted = () =>
  new ProviderAdapterRequestError({
    provider: MUSE,
    method: "steerTurn",
    remoteErrorTag: "muse-follow-up-not-admitted",
    detail: "Muse Code has no available turn for this follow-up.",
  });

// A projected Full access setting cannot survive native policy withdrawal.
// This check runs during stdout delivery, before waiting for the thread lock.
function revokes(binding: MuseBinding, method: string, params: unknown): boolean {
  if (!isRecord(params) || params.sessionId !== binding.sessionId) return false;
  switch (method) {
    case "session/closed":
      return true;
    case "session/statusChanged":
      return params.permissionState !== undefined && !fullPermission(params.permissionState);
    case "session/permissionProfileChanged":
      return params.profileId !== ":unrestricted";
    case "session/modelChanged":
      return params.providerId !== "meta" || params.modelId !== binding.model;
    default:
      return false;
  }
}

export const makeMuseAdapter = Effect.fn("makeMuseAdapter")(function* (
  options: MuseAdapterOptions,
) {
  const { instanceId } = options;
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const lifetime = yield* Scope.Scope;
  const events = yield* PubSub.bounded<ProviderRuntimeEvent>(2048);
  const sessions = new Map<ThreadId, Owner>();
  const locked = makeSessionLock();
  let disposing = false;
  let opening = 0;
  const { loginDeviceCode, isChangingAccount } = yield* makeMuseLogin({
    accountGeneration: options.enabled && options.refresh ? options.instanceGeneration : undefined,
    shared: options.nativeHome === undefined,
    refresh: options.refresh ?? Effect.succeed({ status: "unknown" } as const),
    hasLocalSessions: () => disposing || opening > 0 || sessions.size > 0,
    openHost: (callbacks) =>
      Effect.gen(function* () {
        yield* holdMuseAccount(config.baseDir, options.nativeHome, "change");
        const cwd = yield* fs
          .makeTempDirectoryScoped({ prefix: "cafecode-muse-login-" })
          .pipe(Effect.mapError(() => new MuseTransportError({ reason: "closed" })));
        return yield* openMuseHost({
          binaryPath: options.binaryPath,
          env: options.env,
          nativeHome: options.nativeHome,
          cwd,
          discovery: true,
          ...callbacks,
        });
      }),
  });
  const emit = (event: ProviderRuntimeEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);
  const emitAll = (items: readonly ProviderRuntimeEvent[]) =>
    Effect.forEach(items, emit, { discard: true });
  const requireOwner = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const ctx = sessions.get(threadId);
      return ctx
        ? Effect.succeed(ctx)
        : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: MUSE, threadId }));
    });
  const receipt = (ctx: Owner, turnId: TurnId, payload: MuseSteerReceipt) =>
    emit({
      ...ctx.base(),
      provider: MUSE,
      providerInstanceId: instanceId,
      subagentRuntimeId: ctx.runtimeId,
      type: "turn.steer.muse-receipt",
      turnId,
      payload,
    });
  const settle = Effect.fn("muse.settle")(function* (
    ctx: Owner,
    state: "completed" | "cancelled" | "failed",
  ) {
    const turnId = ctx.session.activeTurnId;
    if (!turnId) return;
    if (ctx.continuation) yield* Deferred.succeed(ctx.continuation, undefined);
    ctx.continuation = undefined;
    for (const entry of ctx.steering?.unconfirmed() ?? []) yield* receipt(ctx, turnId, entry);
    ctx.lastCompleted = state === "completed" && !ctx.steering?.stopping ? turnId : undefined;
    ctx.steering = undefined;
    const base = ctx.base();
    ctx.session = {
      ...ctx.session,
      status: state === "failed" ? "error" : "ready",
      activeTurnId: undefined,
      updatedAt: base.createdAt,
    };
    yield* emit({
      ...base,
      type: "turn.completed",
      turnId,
      payload: {
        state,
        resumeCursor: ctx.session.resumeCursor,
        ...(state === "failed" ? { errorMessage: "The Muse Code turn failed." } : {}),
      },
    });
    if (ctx.finished) yield* Deferred.succeed(ctx.finished, undefined);
    ctx.finished = undefined;
    ctx.projection?.finishTurn();
    if (!ctx.projection?.hasPending()) ctx.projection = undefined;
  });

  // Called under the thread lock. Keep the exact native ownership fence
  // through close, including on an uncertain ACK or a failed startup.
  const retire = (ctx: Owner, exit: "error" | "graceful" | "replace") =>
    Effect.gen(function* () {
      if (sessions.get(ctx.session.threadId) !== ctx) return;
      ctx.account.invalidate();
      yield* Scope.close(ctx.scope, Exit.void);
      if (ctx.projection) yield* emitAll(ctx.projection.retire());
      ctx.projection = undefined;
      yield* settle(ctx, exit === "error" ? "failed" : "cancelled");
      sessions.delete(ctx.session.threadId);
      if (exit !== "replace")
        yield* emit({
          ...ctx.base(),
          type: "session.exited",
          payload:
            exit === "error"
              ? { exitKind: "error", recoverable: true, reason: ownerLost }
              : { exitKind: "graceful" },
        });
    }).pipe(Effect.uninterruptible);

  // A steer can roll over after the target's final answer. Keep Cafe busy
  // across that gap. Only an exact native start can advance this owner.
  const awaitContinuation = Effect.fn("muse.awaitContinuation")(function* (ctx: Owner) {
    const transition = yield* Deferred.make<void>();
    ctx.continuation = transition;
    const guard = Deferred.await(transition).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.flatMap((result) =>
        Option.isSome(result)
          ? Effect.void
          : locked(
              ctx.session.threadId,
              Effect.suspend(() =>
                ctx.continuation === transition ? retire(ctx, "error") : Effect.void,
              ),
            ),
      ),
    );
    yield* guard.pipe(Effect.interruptible, Effect.forkIn(lifetime));
  });

  const interrupt = Effect.fn("muse.interrupt")(function* (ctx: Owner) {
    const steering = ctx.steering;
    if (!steering || ctx.continuation) return yield* retire(ctx, "graceful");
    const turnId = steering.nativeId;
    // Muse launches even a cancelled turn's pending steers as a successor.
    // Reclaim only our outstanding native commands first. If the race is
    // lost or cannot be verified, close this private host instead of
    // interrupting a stale turn or allowing work to continue out of view.
    const pending = steering.stop();
    if (pending.length > 0) {
      const reclaimed = yield* Effect.forEach(
        pending,
        (id) =>
          Effect.gen(function* () {
            const commandId = yield* museCommandId;
            const ack = yield* ctx.binding.host.request("turn/unqueue", {
              sessionId: ctx.binding.sessionId,
              turnId: id,
              commandId,
            });
            if (!hasAck(ack, commandId) || ack.turnId !== id)
              return yield* requestError("turn/unqueue", uncertain);
          }),
        { concurrency: 4, discard: true },
      ).pipe(Effect.timeout("5 seconds"), Effect.result);
      if (reclaimed._tag === "Failure") return yield* retire(ctx, "graceful");
    }
    const commandId = yield* museCommandId;
    const raw = yield* ctx.binding.host
      .request("turn/interrupt", {
        commandId,
        turnId,
        sessionId: ctx.binding.sessionId,
      })
      .pipe(Effect.mapError(nativeError("turn/interrupt")));
    if (!hasAck(raw, commandId) || raw.turnId !== turnId)
      return yield* requestError("turn/interrupt", uncertain);
  });
  const handleFrame = Effect.fn("muse.event")(function* (ctx: Owner, frame: MuseFrame | null) {
    if (sessions.get(ctx.session.threadId) !== ctx) return;
    if (!frame || ctx.revoked()) return yield* retire(ctx, "error");
    const { method, params, reply } = frame;
    const turnId = ctx.session.activeTurnId;
    // Host-wide usage/changed has no session ID. Only the exact admitted
    // owner can request a read. Never journal its account data or authorize
    // a different backend instance to adopt this process's observation.
    if (method === "usage/changed" && !reply) {
      if (turnId && isMuseUsageObservation(params) && !("sessionId" in params))
        yield* emit({
          ...ctx.base(),
          type: "account.rate-limits.updated",
          turnId,
          payload: { rateLimits: { refresh: true } },
        });
      return;
    }
    if (!isRecord(params) || params.sessionId !== ctx.binding.sessionId) {
      reply?.(false);
      return;
    }
    const steering = ctx.steering;
    if (turnId && steering && !reply) {
      if (ctx.continuation && method === "turn/started") {
        if (!steering.continueWith(params)) return yield* retire(ctx, "error");
        yield* Deferred.succeed(ctx.continuation, undefined);
        ctx.continuation = undefined;
        ctx.projection = makeMuseTurnProjection(
          {
            sessionId: ctx.binding.sessionId,
            turnId: steering.nativeId,
            base: ctx.base,
          },
          turnId,
        );
        return;
      }
      if (method === "turn/foregroundCompleted" && params.turnId === steering.nativeId)
        steering.foregroundCompleted();
      if (method === "turn/completed" && params.turnId === steering.nativeId) {
        if (ctx.continuation) return;
        const state = params.terminal;
        if (state !== "completed" && state !== "cancelled" && state !== "failed")
          return yield* retire(ctx, "error");
        if (steering.expectsContinuation()) {
          if (state !== "completed")
            return yield* retire(ctx, state === "failed" ? "error" : "graceful");
          // Never transfer an unresolved native callback to a different turn.
          if (ctx.projection?.hasPending()) return yield* retire(ctx, "error");
          ctx.projection?.finishTurn();
          return yield* awaitContinuation(ctx);
        }
        yield* settle(ctx, state);
        return;
      }
      if (method === "turn/unqueued") {
        const cancelled = steering.reclaimed(params);
        if (cancelled) yield* receipt(ctx, turnId, cancelled);
        return;
      }
      if (method === "item/completed" && !ctx.continuation) {
        const observed = steering.inserted(params);
        if (observed) yield* receipt(ctx, turnId, observed);
      }
    }
    // foregroundCompleted still allows native work. Only the exact
    // turn/completed closes our clock and releases queued follow-ups.
    const projection = ctx.projection;
    if (!projection) {
      reply?.(false);
      return;
    }
    yield* emitAll(projection.project(method, params));
    reply?.(projection.canPresent(method, params));
    if (projection.needsInterruption()) {
      if (turnId) yield* interrupt(ctx).pipe(Effect.ignore);
      yield* retire(ctx, "error");
    } else if (!turnId && !projection.hasPending()) {
      ctx.projection = undefined;
    }
  });

  const startSession: Adapter["startSession"] = (input) =>
    locked(
      input.threadId,
      Effect.gen(function* () {
        const { threadId } = input;
        if (
          disposing ||
          !options.enabled ||
          (input.provider !== undefined && input.provider !== MUSE) ||
          (input.providerInstanceId !== undefined && input.providerInstanceId !== instanceId) ||
          (input.modelSelection !== undefined && input.modelSelection.instanceId !== instanceId) ||
          input.runtimeMode !== "full-access" ||
          (input.interactionMode ?? "default") !== "default" ||
          (input.sandboxMode !== undefined && input.sandboxMode !== "danger-full-access") ||
          (input.approvalPolicy !== undefined && input.approvalPolicy !== "never") ||
          input.maxConcurrentSubagents != null ||
          input.codexContextWindowOverride != null ||
          input.requireIdleForSubagentLimitChange ||
          input.requireIdleForCodexContextWindowChange
        )
          return yield* invalid(
            "startSession",
            "Select the configured Muse Code subscription with Cafe Full access.",
          );
        const cwd = input.cwd ?? config.cwd;
        const roots = yield* canonicalMuseRoots(cwd, input.additionalDirectories ?? []);
        const previous = sessions.get(threadId);
        if (previous) {
          if (
            previous.session.activeTurnId ||
            previous.projection?.hasPending() ||
            !(yield* readMuseIdle(previous.binding).pipe(Effect.orElseSucceed(() => false)))
          )
            return yield* invalid(
              "startSession",
              "Wait for existing Muse work to finish or stop it first.",
            );
          yield* retire(previous, "replace");
        }

        const scope = yield* Scope.make();
        let adopted = false;
        const start = Effect.gen(function* () {
          yield* holdMuseAccount(config.baseDir, options.nativeHome, "chat");
          const inbox = yield* Queue.unbounded<MuseFrame | null>();
          let pending = 0,
            bytes = 0,
            withdrawn = false;
          let owner: Owner | undefined;
          let account: MuseAccount | undefined;
          const broker = readManagementSessionBroker();
          let revokeManagement: (() => void) | undefined;
          const management: ManagementSessionBroker | undefined = broker && {
            issue: (request) =>
              broker.issue(request).pipe(
                Effect.map((grant) => {
                  // Native withdrawal can race bridge setup or a busy turn lock.
                  revokeManagement = grant.revoke;
                  if (withdrawn) grant.revoke();
                  return grant;
                }),
              ),
          };
          const host = yield* openMuseHost({
            binaryPath: options.binaryPath,
            env: options.env,
            nativeHome: options.nativeHome,
            cwd: roots[0] ?? cwd,
            discovery: false,
            sessionMcp: !!management,
            onNotification(method, params) {
              if (method === "account/changed") {
                withdrawn = true;
                account?.invalidate();
              }
              if (owner && revokes(owner.binding, method, params)) withdrawn = true;
              if (withdrawn) revokeManagement?.();
              // Attachment and account IO hold the turn lock. A terminal
              // already observed on stdout must still veto a later write.
              if (
                owner?.steering &&
                (method === "turn/completed" || method === "turn/foregroundCompleted") &&
                isRecord(params) &&
                params.sessionId === owner.binding.sessionId &&
                params.turnId === owner.steering.nativeId
              )
                owner.steering.foregroundCompleted();
            },
            onFrame(frame) {
              // session/resume can carry historical notifications. Never publish
              // them as a live turn or use them to grant a callback.
              if (!owner) {
                frame.reply?.(false);
                return true;
              }
              if (pending >= 2048 || bytes + frame.bytes > 32 * 1024 * 1024) return false;
              pending++;
              bytes += frame.bytes;
              return Queue.offerUnsafe(inbox, frame);
            },
            // A separate slot remains available even at the frame/byte limit.
            onClose() {
              withdrawn = true;
              revokeManagement?.();
              Queue.offerUnsafe(inbox, null);
            },
          });
          account = makeMuseAccount(host);
          const { binding, catalog, cursor } = yield* bindMuseSession(
            options,
            input,
            roots,
            host,
            account,
            management,
          ).pipe(Effect.provideService(ServerConfig, config));
          if (disposing || withdrawn || host.closed)
            return yield* invalid("startSession", ownerLost);
          const runtimeId = SubagentRuntimeId.make(randomUUID());
          const base = (): ProviderRuntimeEventBase => ({
            eventId: EventId.make(randomUUID()),
            createdAt: time(),
            provider: MUSE,
            providerInstanceId: instanceId,
            subagentRuntimeId: runtimeId,
            threadId,
          });
          const now = time();
          const session: ProviderSession = {
            provider: MUSE,
            providerInstanceId: instanceId,
            subagentRuntimeId: runtimeId,
            threadId,
            cwd,
            additionalDirectories: input.additionalDirectories ?? [],
            runtimeMode: input.runtimeMode,
            interactionMode: "default",
            status: "ready",
            model: binding.model,
            modelSelection: input.modelSelection ?? { instanceId, model: binding.model },
            resumeCursor: cursor,
            createdAt: now,
            updatedAt: now,
          };
          const ctx: Owner = {
            scope,
            binding,
            catalog,
            account,
            session,
            runtimeId,
            base,
            projection: undefined,
            finished: undefined,
            steering: undefined,
            lastCompleted: undefined,
            continuation: undefined,
            revoked: () => withdrawn,
          };
          // The pump belongs to the adapter (outside the child scope). A native
          // close wakes it without asking a fiber to join its own finalizer.
          const pump = Effect.gen(function* () {
            while (true) {
              const frame = yield* Queue.take(inbox);
              if (frame) {
                bytes -= frame.bytes;
                pending--;
              }
              yield* locked(
                threadId,
                handleFrame(ctx, frame).pipe(Effect.catchCause(() => retire(ctx, "error"))),
              );
              if (!frame || sessions.get(threadId) !== ctx) return;
            }
          });
          yield* Effect.gen(function* () {
            if (disposing || withdrawn || host.closed)
              return yield* invalid("startSession", ownerLost);
            owner = ctx;
            sessions.set(threadId, ctx);
            adopted = true;
            yield* pump.pipe(Effect.interruptible, Effect.forkIn(lifetime));
            yield* emit({
              ...base(),
              type: "session.started",
              payload: { resume: { resumed: input.resumeCursor != null } },
            });
            yield* emit({
              ...base(),
              type: "thread.started",
              payload: { providerThreadId: binding.sessionId },
            });
            yield* emit({ ...base(), type: "session.state.changed", payload: { state: "ready" } });
          }).pipe(Effect.uninterruptible);
          return session;
        });
        return yield* start.pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.ensuring(
            Effect.suspend(() => (adopted ? Effect.void : Scope.close(scope, Exit.void))),
          ),
          Effect.mapError(nativeError("startSession")),
        );
      }),
    );

  const open: Adapter["startSession"] = (input) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (isChangingAccount())
          return Effect.fail(
            invalid(
              "startSession",
              "Finish signing in or out of Muse Code before starting a chat.",
            ),
          );
        opening++;
        return Effect.void;
      }),
      () => startSession(input),
      () =>
        Effect.sync(() => {
          opening--;
        }),
    );

  const verify = (ctx: Owner) =>
    Effect.gen(function* () {
      yield* ctx.account.verify.pipe(Effect.mapError(nativeError("account/read")));
      if (disposing || ctx.revoked() || ctx.binding.host.closed)
        return yield* invalid("account/read", ownerLost);
    }).pipe(Effect.onError(() => retire(ctx, "error")));

  const sendTurn: Adapter["sendTurn"] = (input) =>
    locked(
      input.threadId,
      Effect.gen(function* () {
        const ctx = yield* requireOwner(input.threadId);
        const { model, sessionId, host } = ctx.binding;
        const selected = input.modelSelection ?? ctx.session.modelSelection;
        if (ctx.session.activeTurnId || ctx.projection?.hasPending())
          return yield* invalid(
            "sendTurn",
            "Muse Code is still working or waiting for a response.",
          );
        if (
          selected?.instanceId !== instanceId ||
          selected.model !== model ||
          (input.interactionMode ?? "default") !== "default" ||
          input.inputOrigin === "scheduled"
        )
          return yield* invalid(
            "sendTurn",
            "Reopen Muse Code with the selected account and model before sending.",
          );
        const effort = effortFor(selected);
        yield* selectMuseModel(ctx.catalog, model, effort).pipe(
          Effect.mapError(nativeError("model/list")),
        );
        const parts = yield* prepareMuseInput(input, config.attachmentsDir);
        yield* readMuseIdle(ctx.binding).pipe(
          Effect.mapError(nativeError("session/read")),
          Effect.onError(() => retire(ctx, "error")),
        );
        // A status snapshot cannot authorize work. Verify the credential lane on
        // this exact host after attachment IO and immediately before the command.
        yield* verify(ctx);
        return yield* Effect.gen(function* () {
          const commandId = yield* museCommandId;
          const turnId = TurnId.make(commandId);
          const finished = yield* Deferred.make<void>();
          if (ctx.revoked()) return yield* invalid("sendTurn", ownerLost);
          const result = yield* host
            .request("turn/start", {
              sessionId,
              commandId,
              input: parts,
              ...(effort ? { reasoningEffort: effort } : {}),
            })
            .pipe(Effect.mapError(() => requestError("turn/start", uncertain)));
          if (
            !hasAck(result, commandId) ||
            result.turnId !== commandId ||
            result.disposition !== "started" ||
            result.startedNewTurn !== true
          )
            return yield* requestError("turn/start", uncertain);
          // Frames can arrive in the same stdout chunk as the ACK. The lock
          // keeps them behind this exact turn's admission and start projection.
          ctx.finished = finished;
          ctx.lastCompleted = undefined;
          ctx.steering = makeMuseSteering(turnId);
          ctx.projection = makeMuseTurnProjection({ sessionId, turnId, base: ctx.base });
          const base = ctx.base();
          ctx.session = {
            ...ctx.session,
            modelSelection: selected,
            status: "running",
            activeTurnId: turnId,
            updatedAt: base.createdAt,
          };
          yield* emit({
            ...base,
            type: "turn.started",
            turnId,
            payload: { model, ...(effort ? { effort } : {}) },
          });
          return { threadId: input.threadId, turnId, resumeCursor: ctx.session.resumeCursor };
        }).pipe(Effect.onError(() => retire(ctx, "error")));
      }),
    );

  const steerTurn: Adapter["steerTurn"] = (input) =>
    locked(
      input.threadId,
      Effect.gen(function* () {
        const ctx = yield* requireOwner(input.threadId);
        const { messageId, intentSequence, expectedTurnId } = input;
        const { host, sessionId } = ctx.binding;
        const steering = ctx.steering;
        if (
          !messageId ||
          intentSequence === undefined ||
          !Number.isSafeInteger(intentSequence) ||
          intentSequence < 0 ||
          input.inputOrigin !== undefined ||
          input.scheduledTarget !== undefined ||
          input.deliveryPriority !== undefined ||
          input.axiomCommand !== undefined
        )
          return yield* invalid("steerTurn", "Muse Code needs an ordinary saved message to steer.");
        // The frame pump may have settled this exact target while the
        // command was waiting for the lock. Stop and newer turns invalidate it.
        if (
          !steering &&
          ctx.lastCompleted === expectedTurnId &&
          !ctx.revoked() &&
          !disposing &&
          !host.closed
        )
          return yield* notAdmitted();
        if (
          !steering ||
          ctx.session.activeTurnId !== expectedTurnId ||
          steering.stopping ||
          ctx.revoked() ||
          disposing ||
          host.closed
        )
          return yield* invalid("steerTurn", "The selected Muse Code turn is no longer active.");
        if (ctx.continuation || !steering.canSubmit() || ctx.projection?.hasPending())
          return yield* notAdmitted();
        const parts = yield* prepareMuseInput(input, config.attachmentsDir, "steerTurn");
        const target = steering.nativeId;
        const ready = yield* readMuseSteerTarget(ctx.binding, target).pipe(
          Effect.mapError(nativeError("session/read")),
          Effect.onError(() => retire(ctx, "error")),
        );
        if (!ready) return yield* notAdmitted();
        const commandId = yield* museCommandId;
        yield* verify(ctx);
        if (!steering.canSubmit()) return yield* notAdmitted();

        // Notifications may precede the response. The same lock protects
        // admission and receipt matching without waiting for model output.
        const result = yield* host
          .request("turn/steer", {
            sessionId,
            expectedTurnId: target,
            commandId,
            input: parts,
          })
          .pipe(
            // Losing the response after writing can leave an invisible
            // native continuation. Join this exact host on transport loss.
            Effect.tapError((cause) =>
              cause.reason === "rejected" ? Effect.void : retire(ctx, "error"),
            ),
            Effect.onInterrupt(() => retire(ctx, "error")),
            Effect.mapError(() => requestError("turn/steer", uncertain)),
          );
        if (!hasAck(result, commandId) || result.turnId !== target)
          return yield* requestError("turn/steer", uncertain);
        steering.admit(commandId, { messageId, intentSequence });
        return {
          threadId: input.threadId,
          turnId: expectedTurnId,
          resumeCursor: ctx.session.resumeCursor,
        };
      }),
    );

  const interruptTurn: Adapter["interruptTurn"] = (threadId, expected) =>
    Effect.gen(function* () {
      const pending = yield* locked(
        threadId,
        Effect.gen(function* () {
          const ctx = yield* requireOwner(threadId);
          const turnId = ctx.session.activeTurnId;
          if (!turnId || (expected !== undefined && expected !== turnId)) return;
          if (ctx.steering?.stopping) return { ctx, turnId, finished: ctx.finished };
          const finished = ctx.finished;
          yield* interrupt(ctx).pipe(Effect.onError(() => retire(ctx, "error")));
          return { ctx, turnId, finished };
        }),
      );
      if (!pending?.finished) return;
      // Release the command lock so the native terminal event can drain. A
      // missing terminal after Stop retires only this attempt's exact owner.
      const settled = yield* Deferred.await(pending.finished).pipe(
        Effect.timeoutOption("5 seconds"),
      );
      if (Option.isNone(settled))
        yield* locked(
          threadId,
          Effect.suspend(() =>
            pending.ctx.session.activeTurnId === pending.turnId
              ? retire(pending.ctx, "error")
              : Effect.void,
          ),
        );
    });

  type Decision =
    | ReturnType<MuseTurnProjection["decide"]>
    | ReturnType<MuseTurnProjection["answer"]>;
  const respond = (ctx: Owner, action: Decision) =>
    Effect.gen(function* () {
      if (!action)
        return yield* invalid(
          "respond",
          "This Muse Code request is unavailable or the answer is invalid.",
        );
      const { method, params } = action;
      yield* Effect.gen(function* () {
        const commandId = yield* museCommandId;
        const result = yield* ctx.binding.host
          .request(method, { ...params, commandId })
          .pipe(Effect.mapError(nativeError(method)));
        if (
          !hasAck(result, commandId) ||
          (method === "approval/decide"
            ? result.approvalId !== params.approvalId
            : result.userInputId !== params.userInputId)
        )
          return yield* requestError(method, uncertain);
      }).pipe(Effect.onError(() => retire(ctx, "error")));
    });
  const respondToRequest: Adapter["respondToRequest"] = (threadId, requestId, decision) =>
    locked(
      threadId,
      Effect.gen(function* () {
        const ctx = yield* requireOwner(threadId);
        yield* verify(ctx);
        if (
          decision === "cancel" &&
          ctx.session.activeTurnId &&
          ctx.projection?.cancelApproval(requestId)
        )
          return yield* interrupt(ctx).pipe(Effect.onError(() => retire(ctx, "error")));
        yield* respond(ctx, ctx.projection?.decide(requestId, decision));
      }),
    );
  const respondToUserInput: Adapter["respondToUserInput"] = (
    threadId,
    requestId,
    answers,
    unanswered,
  ) =>
    locked(
      threadId,
      Effect.gen(function* () {
        const ctx = yield* requireOwner(threadId);
        yield* Effect.try({
          try: () =>
            mapCafeSecretAnswerTexts(answers, (text) => {
              if (containsCafeSecrets(text) || hasCafeSecretReference(text))
                throw new Error("Unsupported secret.");
              return text;
            }),
          catch: () =>
            invalid(
              "respondToUserInput",
              "Invalid Muse Code answer. Cafe Secrets are unavailable.",
            ),
        });
        yield* verify(ctx);
        yield* respond(ctx, ctx.projection?.answer(requestId, answers, unanswered));
      }),
    );
  const stopSession: Adapter["stopSession"] = (threadId) =>
    locked(
      threadId,
      Effect.suspend(() => {
        const ctx = sessions.get(threadId);
        return ctx ? retire(ctx, "graceful") : Effect.void;
      }),
    );
  const stopAll = () =>
    Effect.suspend(() =>
      Effect.forEach([...sessions.keys()], stopSession, { discard: true, concurrency: 4 }),
    );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      disposing = true;
      yield* stopAll().pipe(Effect.orDie);
      yield* PubSub.shutdown(events);
    }),
  );
  return {
    provider: MUSE,
    capabilities: {
      sessionModelSwitch: "restart-resume",
      liveSteer: "supported",
      conversationRollback: "unsupported",
    },
    startSession: open,
    loginDeviceCode,
    sendTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    stopAll,
    reapIdleSession: (threadId, runtimeId) =>
      locked(
        threadId,
        Effect.gen(function* () {
          const ctx = sessions.get(threadId);
          if (
            !ctx ||
            ctx.runtimeId !== runtimeId ||
            ctx.session.activeTurnId ||
            ctx.projection?.hasPending() ||
            ctx.revoked()
          )
            return false;
          if (!(yield* readMuseIdle(ctx.binding).pipe(Effect.orElseSucceed(() => false))))
            return false;
          yield* retire(ctx, "graceful");
          return true;
        }),
      ),
    listSessions: () => Effect.sync(() => Array.from(sessions.values(), (ctx) => ctx.session)),
    hasSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
    getSession: (threadId) =>
      Effect.sync(() => Option.fromUndefinedOr(sessions.get(threadId)?.session)),
    steerTurn,
    readThread: () =>
      Effect.fail(invalid("readThread", "Muse Code does not support Cafe's checkpoint snapshots.")),
    rollbackThread: () =>
      Effect.fail(
        invalid(
          "rollbackThread",
          "Muse rewind creates a new branch. Cafe checkpoint rollback is unavailable.",
        ),
      ),
    streamEvents: Stream.fromPubSub(events),
  } satisfies Adapter;
});
