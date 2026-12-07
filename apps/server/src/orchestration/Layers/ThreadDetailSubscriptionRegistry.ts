import type { ThreadId } from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import {
  ThreadDetailSubscriptionRegistry,
  type ThreadDetailSubscriptionLease,
  type ThreadDetailSubscriptionRegistryShape,
  type ThreadDetailSubscriptionSnapshot,
} from "../Services/ThreadDetailSubscriptionRegistry.ts";

interface SubscriptionEntry {
  readonly subscriberCount: number;
  readonly noSubscribersSinceMs: number | null;
  readonly preservedNoSubscribersSinceMs: number | null;
  readonly hasCommittedHistory: boolean;
}

interface ThreadLockEntry {
  readonly semaphore: Semaphore.Semaphore;
  activeCount: number;
}

const MAX_UNCERTAIN_REAP_ATTEMPTS_PER_THREAD = 16;

const makeThreadDetailSubscriptionRegistry = Effect.gen(function* () {
  const startedAtMs = yield* Clock.currentTimeMillis;
  const state = yield* Ref.make(new Map<ThreadId, SubscriptionEntry>());
  const threadLocks = new Map<ThreadId, ThreadLockEntry>();
  const uncertainReapAttemptsByThread = new Map<ThreadId, Set<string>>();

  const withThreadLock = <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = threadLocks.get(threadId);
        if (entry === undefined) {
          entry = { semaphore: Semaphore.makeUnsafe(1), activeCount: 0 };
          threadLocks.set(threadId, entry);
        }
        entry.activeCount += 1;
        return entry;
      }),
      (entry) => entry.semaphore.withPermit(effect),
      (entry) =>
        Effect.sync(() => {
          entry.activeCount -= 1;
          if (entry.activeCount === 0 && threadLocks.get(threadId) === entry) {
            threadLocks.delete(threadId);
          }
        }),
    );

  const readSnapshot = (threadId: ThreadId): Effect.Effect<ThreadDetailSubscriptionSnapshot> =>
    Ref.get(state).pipe(
      Effect.map((current) => {
        const entry = current.get(threadId);
        return entry !== undefined
          ? {
              subscriberCount: entry.subscriberCount,
              noSubscribersSinceMs: entry.noSubscribersSinceMs,
            }
          : {
              subscriberCount: 0,
              // Upstream Codex starts the no-subscriber timer when the app-server
              // first observes no listeners for the loaded thread. Cafe's backend
              // only knows subscriptions that happened during this process
              // lifetime, so an unseen thread is treated as no-subscriber since
              // backend startup rather than immediately eligible for teardown.
              noSubscribersSinceMs: startedAtMs,
            };
      }),
    );

  const readUncertainAttemptsSync = (threadId: ThreadId): ReadonlyArray<string> => {
    const attempts = uncertainReapAttemptsByThread.get(threadId);
    return attempts ? Array.from(attempts) : [];
  };

  // Safe to invoke while already holding `withThreadLock(threadId)` (for
  // example inside `runWhileUnsubscribed`'s `onExit` hook) without re-entering
  // the per-thread semaphore.
  const recordUncertainReapAttempt: NonNullable<
    ThreadDetailSubscriptionRegistryShape["recordUncertainReapAttempt"]
  > = (threadId, attemptId) =>
    Effect.sync(() => {
      let attempts = uncertainReapAttemptsByThread.get(threadId);
      if (attempts === undefined) {
        attempts = new Set<string>();
        uncertainReapAttemptsByThread.set(threadId, attempts);
      }
      if (attempts.size >= MAX_UNCERTAIN_REAP_ATTEMPTS_PER_THREAD) {
        const oldest = attempts.values().next().value;
        if (oldest !== undefined) {
          attempts.delete(oldest);
        }
      }
      attempts.add(attemptId);
    });

  const clearUncertainReapAttempt: NonNullable<
    ThreadDetailSubscriptionRegistryShape["clearUncertainReapAttempt"]
  > = (threadId, attemptId) =>
    Effect.sync(() => {
      const attempts = uncertainReapAttemptsByThread.get(threadId);
      if (attempts === undefined) {
        return;
      }
      attempts.delete(attemptId);
      if (attempts.size === 0) {
        uncertainReapAttemptsByThread.delete(threadId);
      }
    });

  const getUncertainReapAttempts: NonNullable<
    ThreadDetailSubscriptionRegistryShape["getUncertainReapAttempts"]
  > = (threadId) => Effect.sync(() => readUncertainAttemptsSync(threadId));

  const retain: ThreadDetailSubscriptionRegistryShape["retain"] = (threadId) =>
    withThreadLock(
      threadId,
      Ref.update(state, (current) => {
        const next = new Map(current);
        const entry = next.get(threadId);
        next.set(threadId, {
          subscriberCount: (entry?.subscriberCount ?? 0) + 1,
          noSubscribersSinceMs: null,
          preservedNoSubscribersSinceMs: null,
          hasCommittedHistory: true,
        });
        return next;
      }),
    );

  const release: ThreadDetailSubscriptionRegistryShape["release"] = (threadId) =>
    withThreadLock(
      threadId,
      Effect.gen(function* () {
        const releasedAtMs = yield* Clock.currentTimeMillis;
        yield* Ref.update(state, (current) => {
          const entry = current.get(threadId);
          if (entry === undefined || entry.subscriberCount <= 0) {
            return current;
          }

          const next = new Map(current);
          const subscriberCount = entry.subscriberCount - 1;
          next.set(threadId, {
            subscriberCount,
            noSubscribersSinceMs: subscriberCount === 0 ? releasedAtMs : entry.noSubscribersSinceMs,
            preservedNoSubscribersSinceMs: null,
            hasCommittedHistory: true,
          });
          return next;
        });
      }),
    );

  const acquire: NonNullable<ThreadDetailSubscriptionRegistryShape["acquire"]> = (threadId) =>
    withThreadLock(
      threadId,
      Effect.gen(function* () {
        yield* Ref.update(state, (current) => {
          const entry = current.get(threadId);
          const next = new Map(current);
          next.set(threadId, {
            subscriberCount: (entry?.subscriberCount ?? 0) + 1,
            noSubscribersSinceMs: null,
            // Keep the prior no-subscriber timestamp across overlapping
            // tentative acquires until at least one active lease commits.
            preservedNoSubscribersSinceMs:
              entry?.preservedNoSubscribersSinceMs ?? entry?.noSubscribersSinceMs ?? null,
            hasCommittedHistory: entry?.hasCommittedHistory ?? false,
          });
          return next;
        });
        const uncertainReapAttemptIds = readUncertainAttemptsSync(threadId);
        let committed = false;
        let released = false;

        const commit = withThreadLock(
          threadId,
          Effect.gen(function* () {
            if (committed || released) {
              return;
            }
            committed = true;
            yield* Ref.update(state, (current) => {
              const entry = current.get(threadId);
              if (
                entry === undefined ||
                (entry.hasCommittedHistory && entry.preservedNoSubscribersSinceMs === null)
              ) {
                return current;
              }
              const next = new Map(current);
              next.set(threadId, {
                ...entry,
                preservedNoSubscribersSinceMs: null,
                hasCommittedHistory: true,
              });
              return next;
            });
          }),
        );

        const releaseLease = withThreadLock(
          threadId,
          Effect.gen(function* () {
            if (released) {
              return;
            }
            released = true;
            const releasedAtMs = yield* Clock.currentTimeMillis;
            yield* Ref.update(state, (current) => {
              const entry = current.get(threadId);
              if (entry === undefined || entry.subscriberCount <= 0) {
                return current;
              }
              const next = new Map(current);
              const subscriberCount = entry.subscriberCount - 1;
              if (subscriberCount === 0 && !committed) {
                if (!entry.hasCommittedHistory) {
                  next.delete(threadId);
                } else {
                  next.set(threadId, {
                    subscriberCount: 0,
                    noSubscribersSinceMs: entry.preservedNoSubscribersSinceMs ?? releasedAtMs,
                    preservedNoSubscribersSinceMs: null,
                    hasCommittedHistory: true,
                  });
                }
                return next;
              }
              next.set(threadId, {
                subscriberCount,
                noSubscribersSinceMs:
                  subscriberCount === 0 ? releasedAtMs : entry.noSubscribersSinceMs,
                preservedNoSubscribersSinceMs:
                  subscriberCount === 0 ? null : entry.preservedNoSubscribersSinceMs,
                hasCommittedHistory: entry.hasCommittedHistory || committed,
              });
              return next;
            });
          }),
        );

        return {
          commit,
          release: releaseLease,
          uncertainReapAttemptIds,
        } satisfies ThreadDetailSubscriptionLease;
      }),
    );

  const snapshot: ThreadDetailSubscriptionRegistryShape["snapshot"] = (threadId) =>
    readSnapshot(threadId);

  const runWhileUnsubscribed: NonNullable<
    ThreadDetailSubscriptionRegistryShape["runWhileUnsubscribed"]
  > = (threadId, fn) =>
    withThreadLock(
      threadId,
      Effect.gen(function* () {
        const current = yield* readSnapshot(threadId);
        if (current.subscriberCount > 0) {
          return Option.none();
        }
        return Option.some(yield* fn(current));
      }),
    );

  return {
    retain,
    release,
    acquire,
    snapshot,
    recordUncertainReapAttempt,
    clearUncertainReapAttempt,
    getUncertainReapAttempts,
    runWhileUnsubscribed,
  } satisfies ThreadDetailSubscriptionRegistryShape;
});

export const ThreadDetailSubscriptionRegistryLive = Layer.effect(
  ThreadDetailSubscriptionRegistry,
  makeThreadDetailSubscriptionRegistry,
);
