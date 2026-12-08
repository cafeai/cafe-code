import { randomUUID } from "node:crypto";
import type {
  OrchestrationLiveWork,
  OrchestrationThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
} from "@cafecode/contracts";
import { ProviderDaemonHttpStatusError } from "@cafecode/shared/providerDaemonHttp";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ThreadDetailSubscriptionRegistry,
  type ThreadDetailSubscriptionRegistryShape,
  type ThreadDetailSubscriptionSnapshot,
} from "../../orchestration/Services/ThreadDetailSubscriptionRegistry.ts";
import { reconcileStoppedRuntimeSessions } from "../../persistence/RuntimeSessionReconciliation.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../Services/ProviderSessionDirectory.ts";
import {
  ProviderSessionReaper,
  type ProviderSessionReaperShape,
} from "../Services/ProviderSessionReaper.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import type { ProviderServiceError } from "../Errors.ts";
import type { PersistenceSqlError } from "../../persistence/Errors.ts";

const DEFAULT_INACTIVITY_THRESHOLD_MS = 10 * 60 * 1000;
const DEFAULT_OVERFLOW_INACTIVITY_THRESHOLD_MS = 2 * 60 * 1000;
const DEFAULT_MAX_WARM_IDLE_SESSIONS = 3;
const DEFAULT_SWEEP_INTERVAL_MS = 2 * 60 * 1000;

// Only these typed refusals establish that the reap/fence request was rejected
// before crossing its native retirement boundary (matching RemoteProviderService's
// pre-execution refusal set plus daemon HTTP auth/decode rejections). Transport
// resets, timeouts, 5xx responses, persistence failures, interrupts, and defects
// remain inconclusive so the attempt is fenced before reopening or re-sweeping.
const DEFINITE_PRE_EXECUTION_REAP_REFUSAL_TAGS = new Set([
  "ProviderValidationError",
  "ProviderAdapterValidationError",
  "ProviderUnsupportedError",
  "ProviderInstanceNotFoundError",
  "ProviderSessionNotFoundError",
  "ProviderAdapterSessionNotFoundError",
  "ProviderAdapterSessionClosedError",
  "ProviderDaemonThreadRetired",
  "ProviderDaemonMissingCommandId",
  "ProviderDaemonAuthenticationError",
]);

export function isDefinitePreExecutionReapRefusal(cause: Cause.Cause<unknown>): boolean {
  if (cause.reasons.length !== 1) {
    return false;
  }
  const [reason] = cause.reasons;
  if (reason === undefined || !Cause.isFailReason(reason)) {
    return false;
  }
  const error = reason.error;
  if (error === null || typeof error !== "object") {
    return false;
  }
  const tag = "_tag" in error && typeof error._tag === "string" ? error._tag : undefined;
  if (tag !== undefined && DEFINITE_PRE_EXECUTION_REAP_REFUSAL_TAGS.has(tag)) {
    return true;
  }
  if (tag === "ProviderAdapterRequestError") {
    const remoteErrorTag =
      "remoteErrorTag" in error && typeof error.remoteErrorTag === "string"
        ? error.remoteErrorTag
        : undefined;
    if (
      remoteErrorTag !== undefined &&
      DEFINITE_PRE_EXECUTION_REAP_REFUSAL_TAGS.has(remoteErrorTag)
    ) {
      return true;
    }
    const innerCause = "cause" in error ? error.cause : undefined;
    if (
      innerCause instanceof ProviderDaemonHttpStatusError &&
      (innerCause.statusCode === 400 ||
        innerCause.statusCode === 401 ||
        innerCause.statusCode === 403)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Join or block each unsettled Codex idle reap before dispatching live turns.
 * A decode refusal can come from a daemon that admits reaps with an older
 * request shape. Clear pending ids only after the daemon acknowledges fencing.
 */
export function fenceUncertainCodexReapAttemptsForReopen(input: {
  readonly threadId: ThreadId;
  readonly reapIds: ReadonlyArray<string>;
  readonly fenceIdleCodexReap: NonNullable<ProviderServiceShape["fenceIdleCodexReap"]>;
  readonly clearUncertainReapAttempt?: ThreadDetailSubscriptionRegistryShape["clearUncertainReapAttempt"];
}): Effect.Effect<void, ProviderServiceError | PersistenceSqlError> {
  if (input.reapIds.length === 0) {
    return Effect.void;
  }
  return Effect.forEach(
    input.reapIds,
    (reapId) =>
      input
        .fenceIdleCodexReap({
          threadId: input.threadId,
          reapId,
        })
        .pipe(
          Effect.andThen(
            input.clearUncertainReapAttempt
              ? input.clearUncertainReapAttempt(input.threadId, reapId)
              : Effect.void,
          ),
          Effect.tapError((cause) =>
            Effect.logWarning("provider.session.fence-idle-reap-failed", {
              threadId: input.threadId,
              reapId,
              cause,
            }),
          ),
        ),
    { concurrency: "unbounded", discard: true },
  );
}

function hasProjectedActiveOrUnknownLiveWork(
  liveWork: OrchestrationLiveWork | undefined,
  runtimeId: SubagentRuntimeId,
): boolean {
  if (!liveWork || liveWork.runtimeId !== runtimeId) {
    return false;
  }
  return (
    liveWork.taskCount > 0 ||
    liveWork.agentCount > 0 ||
    (liveWork.unconfirmedAgentIds?.length ?? 0) > 0 ||
    liveWork.unconfirmedAgentIdsTruncated === true
  );
}

function isProjectedSessionIdleForNativeReap(input: {
  readonly binding: ProviderRuntimeBinding;
  readonly thread: OrchestrationThreadShell | undefined;
  readonly expectedProvider: ProviderDriverKind;
  readonly expectedInstanceId: ProviderInstanceId;
  readonly expectedRuntimeId: SubagentRuntimeId;
}): boolean {
  const { binding, thread, expectedProvider, expectedInstanceId, expectedRuntimeId } = input;
  const session = thread?.session;
  const payload = binding.runtimePayload;
  const canConfirmNativeIdle =
    session?.status === "ready" ||
    (String(expectedProvider) !== "codex" &&
      (session?.status === "interrupted" || session?.status === "error"));
  return !(
    binding.status === "stopped" ||
    binding.provider !== expectedProvider ||
    binding.providerInstanceId !== expectedInstanceId ||
    !thread ||
    !session ||
    session.activeTurnId != null ||
    !canConfirmNativeIdle ||
    session.providerName !== expectedProvider ||
    session.providerInstanceId !== expectedInstanceId ||
    session.subagentRuntimeId !== expectedRuntimeId ||
    !payload ||
    typeof payload !== "object" ||
    Object.getOwnPropertyDescriptor(payload, "subagentRuntimeId")?.value !== expectedRuntimeId ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    hasProjectedActiveOrUnknownLiveWork(thread.liveWork, expectedRuntimeId)
  );
}

export interface ProviderSessionReaperLiveOptions {
  readonly inactivityThresholdMs?: number;
  readonly overflowInactivityThresholdMs?: number;
  readonly maxWarmIdleSessions?: number;
  readonly sweepIntervalMs?: number;
}

const makeProviderSessionReaper = (options?: ProviderSessionReaperLiveOptions) =>
  Effect.gen(function* () {
    const providerService = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const threadDetailSubscriptionRegistry = yield* ThreadDetailSubscriptionRegistry;
    const sql = yield* SqlClient.SqlClient;

    const inactivityThresholdMs = Math.max(
      1,
      options?.inactivityThresholdMs ?? DEFAULT_INACTIVITY_THRESHOLD_MS,
    );
    const overflowInactivityThresholdMs = Math.min(
      inactivityThresholdMs,
      Math.max(
        1,
        options?.overflowInactivityThresholdMs ?? DEFAULT_OVERFLOW_INACTIVITY_THRESHOLD_MS,
      ),
    );
    const maxWarmIdleSessions = Math.max(
      0,
      Math.floor(options?.maxWarmIdleSessions ?? DEFAULT_MAX_WARM_IDLE_SESSIONS),
    );
    const sweepIntervalMs = Math.max(1, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);

    const reconcileStoppedRuntimeProjection = reconcileStoppedRuntimeSessions.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.catchCause((cause) =>
        Effect.logWarning("provider.session.reaper.reconcile-stopped-runtime-failed", {
          cause,
        }),
      ),
    );

    const sweep = Effect.gen(function* () {
      yield* reconcileStoppedRuntimeProjection;

      const bindings = yield* directory.listActiveBindings
        ? directory.listActiveBindings()
        : directory.listBindings();
      const now = yield* Clock.currentTimeMillis;
      let reapedCount = 0;

      // Parse active bindings and iterate oldest-first (LRU). Up to
      // `maxWarmIdleSessions` live sessions remain warm until
      // `inactivityThresholdMs`; older idle overflow sessions become eligible
      // once idle for `overflowInactivityThresholdMs` while keeping every
      // active-turn, pending-attention, subagent, subscriber, and native lock
      // safety fence intact.
      const activeCandidates: Array<{
        readonly binding: (typeof bindings)[number];
        readonly lastSeenMs: number;
      }> = [];
      for (const binding of bindings) {
        if (binding.status === "stopped") {
          continue;
        }
        const lastSeenMs = Date.parse(binding.lastSeenAt);
        if (Number.isNaN(lastSeenMs)) {
          yield* Effect.logWarning("provider.session.reaper.invalid-last-seen", {
            threadId: binding.threadId,
            provider: binding.provider,
            lastSeenAt: binding.lastSeenAt,
          });
          continue;
        }
        activeCandidates.push({ binding, lastSeenMs });
      }
      const orderedCandidates = activeCandidates.toSorted(
        (left, right) => left.lastSeenMs - right.lastSeenMs,
      );

      // Saved bindings remain useful for a resume even after their native
      // owner disappears. Only the live inventory can establish pressure.
      const liveSessions =
        orderedCandidates.length > maxWarmIdleSessions &&
        orderedCandidates.some(({ lastSeenMs }) => {
          const age = now - lastSeenMs;
          return age >= overflowInactivityThresholdMs && age < inactivityThresholdMs;
        })
          ? yield* providerService.listSessions().pipe(
              Effect.timeoutOption(Duration.seconds(5)),
              Effect.map(Option.getOrElse(() => [])),
              Effect.catchDefect(() => Effect.succeed([])),
            )
          : [];
      const liveByThreadId = new Map(
        liveSessions
          .filter((session) => session.status !== "closed")
          .map((session) => [session.threadId, session]),
      );
      let remainingLiveCount = liveByThreadId.size;

      for (const { binding, lastSeenMs } of orderedCandidates) {
        const nativeSession = liveByThreadId.get(binding.threadId);
        const hasLiveOwner =
          nativeSession !== undefined &&
          nativeSession.provider === binding.provider &&
          nativeSession.providerInstanceId === binding.providerInstanceId;
        const lruOverflow = hasLiveOwner && remainingLiveCount > maxWarmIdleSessions;
        const effectiveThresholdMs = lruOverflow
          ? overflowInactivityThresholdMs
          : inactivityThresholdMs;
        const idleDurationMs = now - lastSeenMs;
        if (idleDurationMs < effectiveThresholdMs) {
          continue;
        }

        const isCodex = String(binding.provider) === "codex";
        const lookupThreadShellById =
          projectionSnapshotQuery.getThreadShellForIdleReap ??
          projectionSnapshotQuery.getThreadShellByIdIncludingArchived ??
          projectionSnapshotQuery.getThreadShellById;
        const thread = yield* lookupThreadShellById(binding.threadId).pipe(
          Effect.map(Option.getOrUndefined),
        );
        if (thread?.session?.activeTurnId != null) {
          yield* Effect.logDebug("provider.session.reaper.skipped-active-turn", {
            threadId: binding.threadId,
            provider: binding.provider,
            activeTurnId: thread.session.activeTurnId,
            idleDurationMs,
          });
          continue;
        }
        if (thread?.hasPendingApprovals || thread?.hasPendingUserInput) {
          yield* Effect.logDebug("provider.session.reaper.skipped-pending-attention", {
            threadId: binding.threadId,
            provider: binding.provider,
            hasPendingApprovals: thread.hasPendingApprovals,
            hasPendingUserInput: thread.hasPendingUserInput,
            idleDurationMs,
          });
          continue;
        }

        const hasNativeIdleReap =
          binding.provider === "gemini" || binding.provider === "claudeAgent" || isCodex;
        if (
          !hasNativeIdleReap &&
          thread?.session &&
          (thread.session.status === "starting" || thread.session.status === "running")
        ) {
          yield* Effect.logDebug("provider.session.reaper.skipped-busy-session", {
            threadId: binding.threadId,
            provider: binding.provider,
            sessionStatus: thread.session.status,
            idleDurationMs,
          });
          continue;
        }

        let reapReason = lruOverflow ? "lru_overflow_inactivity" : "inactivity_threshold";
        let noSubscriberDurationMs: number | null = null;
        let reapIdleSession: Effect.Effect<boolean, ProviderServiceError | PersistenceSqlError>;
        if (isCodex) {
          const subscription = yield* threadDetailSubscriptionRegistry.snapshot(binding.threadId);
          if (subscription.subscriberCount > 0) {
            yield* Effect.logDebug("provider.session.reaper.skipped-codex-subscribed", {
              threadId: binding.threadId,
              subscriberCount: subscription.subscriberCount,
              idleDurationMs,
            });
            continue;
          }

          const noSubscribersSinceMs = subscription.noSubscribersSinceMs ?? now;
          noSubscriberDurationMs = now - noSubscribersSinceMs;
          const unloadEligibleAtMs =
            Math.max(lastSeenMs, noSubscribersSinceMs) + effectiveThresholdMs;

          // Upstream Codex app-server unloads TUI sessions only after both
          // conditions have been true for the unload window: no subscribers
          // and no thread activity. It computes the target as
          // max(no_subscribers_since, inactive_since) + THREAD_UNLOADING_DELAY.
          // Cafe's persisted `lastSeenAt` is the closest backend-side
          // equivalent of app-server thread activity, so Codex sessions use
          // that same two-clock gate before asking the native owner to confirm
          // whole-tree idleness under its lifecycle lock.
          if (now < unloadEligibleAtMs) {
            yield* Effect.logDebug("provider.session.reaper.skipped-codex-unload-window", {
              threadId: binding.threadId,
              idleDurationMs,
              noSubscriberDurationMs,
              unloadEligibleInMs: unloadEligibleAtMs - now,
            });
            continue;
          }
        }
        if (hasNativeIdleReap) {
          const reapNativeIdleSession =
            binding.provider === "gemini"
              ? providerService.reapIdleGeminiSession
              : binding.provider === "claudeAgent"
                ? providerService.reapIdleClaudeSession
                : providerService.reapIdleCodexSession;
          const session = thread?.session;
          const runtimeId = session?.subagentRuntimeId;
          const instanceId = binding.providerInstanceId;
          // A ready root turn may still own native background work or unknown
          // native agent liveness. Check the exact projected generation and
          // current attention before asking the native owner to decide under
          // its own lifecycle lock.
          if (
            !reapNativeIdleSession ||
            !runtimeId ||
            !instanceId ||
            !isProjectedSessionIdleForNativeReap({
              binding,
              thread,
              expectedProvider: binding.provider,
              expectedInstanceId: instanceId,
              expectedRuntimeId: runtimeId,
            })
          ) {
            continue;
          }
          reapReason =
            binding.provider === "gemini"
              ? "gemini_confirmed_idle"
              : binding.provider === "claudeAgent"
                ? "claude_confirmed_idle"
                : "codex_confirmed_idle";
          if (isCodex) {
            const runWhileUnsubscribed = <A, E>(
              threadId: ThreadId,
              fn: (
                subscription: ThreadDetailSubscriptionSnapshot,
                pendingReapIds: ReadonlyArray<string>,
              ) => Effect.Effect<A, E>,
            ): Effect.Effect<Option.Option<A>, E> =>
              threadDetailSubscriptionRegistry.runWhileUnsubscribed
                ? threadDetailSubscriptionRegistry.runWhileUnsubscribed(threadId, fn)
                : threadDetailSubscriptionRegistry
                    .snapshot(threadId)
                    .pipe(
                      Effect.flatMap((subscription) =>
                        subscription.subscriberCount > 0
                          ? Effect.succeed(Option.none<A>())
                          : fn(subscription, []).pipe(Effect.map(Option.some)),
                      ),
                    );
            // Re-validate clocks, binding/projection state, and write ahead the
            // new reapId under the per-thread subscription lock (local SQLite
            // only — never hold the lock across a daemon RPC), then execute the
            // bounded reap RPC outside the lock. A concurrent reopen therefore
            // never waits behind a stalled reap RPC; it immediately sees reapId
            // and serializes/fences on the daemon's lifecycle lock instead.
            reapIdleSession = Effect.gen(function* () {
              if (
                threadDetailSubscriptionRegistry.getUncertainReapAttempts &&
                providerService.fenceIdleCodexReap
              ) {
                const previousUncertain =
                  yield* threadDetailSubscriptionRegistry.getUncertainReapAttempts(
                    binding.threadId,
                  );
                yield* fenceUncertainCodexReapAttemptsForReopen({
                  threadId: binding.threadId,
                  reapIds: previousUncertain,
                  fenceIdleCodexReap: providerService.fenceIdleCodexReap,
                  clearUncertainReapAttempt:
                    threadDetailSubscriptionRegistry.clearUncertainReapAttempt,
                });
              }

              const reservedReapId = yield* runWhileUnsubscribed(
                binding.threadId,
                (lockedSubscription, pendingReapIds) =>
                  Effect.gen(function* () {
                    if (pendingReapIds.length > 0) {
                      return undefined;
                    }
                    const lockedNow = yield* Clock.currentTimeMillis;
                    const freshBinding = directory.getBindingWithMetadata
                      ? Option.getOrUndefined(
                          yield* directory.getBindingWithMetadata(binding.threadId),
                        )
                      : (yield* directory.listBindings()).find(
                          (candidate) => candidate.threadId === binding.threadId,
                        );
                    if (!freshBinding || freshBinding.status === "stopped") {
                      return undefined;
                    }
                    const freshLastSeenMs = Date.parse(freshBinding.lastSeenAt);
                    if (Number.isNaN(freshLastSeenMs)) {
                      return undefined;
                    }
                    const lockedNoSubscribersSinceMs =
                      lockedSubscription.noSubscribersSinceMs ?? lockedNow;
                    noSubscriberDurationMs = lockedNow - lockedNoSubscribersSinceMs;
                    const lockedUnloadEligibleAtMs =
                      Math.max(freshLastSeenMs, lockedNoSubscribersSinceMs) + effectiveThresholdMs;
                    if (lockedNow < lockedUnloadEligibleAtMs) {
                      return undefined;
                    }
                    const freshThread = yield* lookupThreadShellById(binding.threadId).pipe(
                      Effect.map(Option.getOrUndefined),
                    );
                    if (
                      !isProjectedSessionIdleForNativeReap({
                        binding: freshBinding,
                        thread: freshThread,
                        expectedProvider: binding.provider,
                        expectedInstanceId: instanceId,
                        expectedRuntimeId: runtimeId,
                      })
                    ) {
                      return undefined;
                    }
                    const reapId = randomUUID();
                    // Persist write-ahead BEFORE releasing the subscription lock
                    // and sending the daemon RPC so both concurrent reopens and
                    // replacement backends after a server crash fence this reap.
                    if (
                      threadDetailSubscriptionRegistry.recordUncertainReapAttempt &&
                      !(yield* threadDetailSubscriptionRegistry.recordUncertainReapAttempt(
                        binding.threadId,
                        reapId,
                      ))
                    ) {
                      return undefined;
                    }
                    return reapId;
                  }),
              ).pipe(Effect.map(Option.getOrUndefined));

              if (reservedReapId === undefined) {
                return false;
              }

              const reapExit = yield* reapNativeIdleSession({
                threadId: binding.threadId,
                providerInstanceId: instanceId,
                runtimeId,
                reapId: reservedReapId,
              }).pipe(Effect.exit);
              const definiteOutcome =
                Exit.isSuccess(reapExit) || isDefinitePreExecutionReapRefusal(reapExit.cause);
              if (definiteOutcome && threadDetailSubscriptionRegistry.clearUncertainReapAttempt) {
                yield* Effect.uninterruptible(
                  threadDetailSubscriptionRegistry
                    .clearUncertainReapAttempt(binding.threadId, reservedReapId)
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("provider.session.reaper.clear-pending-reap-failed", {
                          threadId: binding.threadId,
                          reapId: reservedReapId,
                          cause,
                        }),
                      ),
                    ),
                );
              }
              if (Exit.isFailure(reapExit)) {
                return yield* Effect.failCause(reapExit.cause);
              }
              return reapExit.value;
            });
          } else {
            reapIdleSession = reapNativeIdleSession({
              threadId: binding.threadId,
              providerInstanceId: instanceId,
              runtimeId,
            });
          }
        } else {
          const reapManagedIdleSession = providerService.reapIdleSession;
          const session = thread?.session;
          const instanceId = binding.providerInstanceId;
          // Never fall back to unconditional stopSession: the provider service
          // must re-check `expectedLastSeenAt` and native adapter idleness
          // atomically under its per-thread lifecycle lock.
          if (
            !reapManagedIdleSession ||
            !instanceId ||
            !thread ||
            !session ||
            (session.status !== "ready" &&
              !(
                binding.provider === "opencode" &&
                (session.status === "interrupted" || session.status === "error")
              )) ||
            session.providerName !== binding.provider ||
            (session.providerInstanceId !== undefined && session.providerInstanceId !== instanceId)
          ) {
            continue;
          }
          reapIdleSession = reapManagedIdleSession({
            threadId: binding.threadId,
            provider: binding.provider,
            providerInstanceId: instanceId,
            expectedLastSeenAt: binding.lastSeenAt,
          });
        }

        const reaped = yield* reapIdleSession.pipe(
          Effect.tap((stopped) =>
            stopped
              ? Effect.logInfo("provider.session.reaped", {
                  threadId: binding.threadId,
                  provider: binding.provider,
                  idleDurationMs,
                  noSubscriberDurationMs,
                  lruOverflow,
                  reason: reapReason,
                })
              : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("provider.session.reaper.stop-failed", {
              threadId: binding.threadId,
              provider: binding.provider,
              idleDurationMs,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );

        if (reaped) {
          reapedCount += 1;
          if (hasLiveOwner) remainingLiveCount -= 1;
        }
      }

      if (reapedCount > 0) {
        yield* Effect.logInfo("provider.session.reaper.sweep-complete", {
          reapedCount,
          totalBindings: bindings.length,
        });
      }
    });

    const start: ProviderSessionReaperShape["start"] = () =>
      Effect.gen(function* () {
        // Repair stale projection state synchronously during startup so a
        // renderer reconnect cannot observe a stopped provider process as an
        // indefinitely running turn.
        yield* reconcileStoppedRuntimeProjection;
        yield* Effect.forkScoped(
          sweep.pipe(
            Effect.catch((error: unknown) =>
              Effect.logWarning("provider.session.reaper.sweep-failed", {
                error,
              }),
            ),
            Effect.catchDefect((defect: unknown) =>
              Effect.logWarning("provider.session.reaper.sweep-defect", {
                defect,
              }),
            ),
            Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs))),
          ),
        );

        yield* Effect.logInfo("provider.session.reaper.started", {
          inactivityThresholdMs,
          overflowInactivityThresholdMs,
          maxWarmIdleSessions,
          sweepIntervalMs,
        });
      });

    return {
      runSweepOnce: sweep,
      start,
    } satisfies ProviderSessionReaperShape;
  });

export const makeProviderSessionReaperLive = (options?: ProviderSessionReaperLiveOptions) =>
  Layer.effect(ProviderSessionReaper, makeProviderSessionReaper(options));

export const ProviderSessionReaperLive = makeProviderSessionReaperLive();
