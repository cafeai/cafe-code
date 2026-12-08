import { ThreadId } from "@cafecode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { PersistenceSqlError, toPersistenceSqlError } from "../../persistence/Errors.ts";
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
  const sql = yield* SqlClient.SqlClient;
  const startedAtMs = yield* Clock.currentTimeMillis;
  const state = yield* Ref.make(new Map<ThreadId, SubscriptionEntry>());
  const threadLocks = new Map<ThreadId, ThreadLockEntry>();
  const uncertainReapAttemptsByThread = new Map<ThreadId, Set<string>>();

  // Hydrate any Codex idle-reap attempts written ahead before a prior backend
  // process crashed or restarted so reopen/turn/reaper paths fence them even
  // across backend replacement while normal threads keep zero-SQL lookups.
  const persistedPendingReaps = yield* sql<{
    readonly threadId: string;
    readonly reapId: string;
  }>`
    SELECT thread_id AS "threadId", reap_id AS "reapId"
    FROM pending_idle_codex_reaps
    ORDER BY created_at ASC, reap_id ASC
  `.pipe(
    Effect.mapError(
      toPersistenceSqlError("ThreadDetailSubscriptionRegistry.hydratePendingIdleCodexReaps"),
    ),
  );
  for (const row of persistedPendingReaps) {
    const threadId = ThreadId.make(row.threadId);
    let attempts = uncertainReapAttemptsByThread.get(threadId);
    if (attempts === undefined) {
      attempts = new Set<string>();
      uncertainReapAttemptsByThread.set(threadId, attempts);
    }
    attempts.add(row.reapId);
  }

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
  // example inside `runWhileUnsubscribed`) without re-entering the per-thread
  // semaphore. Persists write-ahead to SQLite before mutating memory and never
  // silently evicts an unfenced reapId when at capacity.
  const recordUncertainReapAttempt: NonNullable<
    ThreadDetailSubscriptionRegistryShape["recordUncertainReapAttempt"]
  > = (threadId, reapId) =>
    Effect.gen(function* () {
      const existing = uncertainReapAttemptsByThread.get(threadId);
      if (existing?.has(reapId)) {
        return true;
      }
      if (existing !== undefined && existing.size >= MAX_UNCERTAIN_REAP_ATTEMPTS_PER_THREAD) {
        return yield* new PersistenceSqlError({
          operation: "ThreadDetailSubscriptionRegistry.recordUncertainReapAttempt",
          detail: `Pending idle Codex reap capacity exceeded for thread ${threadId}`,
        });
      }
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const inserted = yield* sql`
        INSERT INTO pending_idle_codex_reaps (thread_id, reap_id, created_at)
        SELECT ${threadId}, ${reapId}, ${createdAt}
        WHERE NOT EXISTS (SELECT 1 FROM hard_deleted_threads WHERE thread_id = ${threadId})
        ON CONFLICT (thread_id, reap_id) DO NOTHING
        RETURNING reap_id
      `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ThreadDetailSubscriptionRegistry.recordUncertainReapAttempt"),
        ),
      );
      if (inserted.length === 0) {
        return false;
      }
      let attempts = uncertainReapAttemptsByThread.get(threadId);
      if (attempts === undefined) {
        attempts = new Set<string>();
        uncertainReapAttemptsByThread.set(threadId, attempts);
      }
      attempts.add(reapId);
      return true;
    });

  const clearUncertainReapAttempt: NonNullable<
    ThreadDetailSubscriptionRegistryShape["clearUncertainReapAttempt"]
  > = (threadId, reapId) =>
    Effect.gen(function* () {
      yield* sql`
        DELETE FROM pending_idle_codex_reaps
        WHERE thread_id = ${threadId}
          AND reap_id = ${reapId}
      `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ThreadDetailSubscriptionRegistry.clearUncertainReapAttempt"),
        ),
      );
      const attempts = uncertainReapAttemptsByThread.get(threadId);
      if (attempts === undefined) {
        return;
      }
      attempts.delete(reapId);
      if (attempts.size === 0) {
        uncertainReapAttemptsByThread.delete(threadId);
      }
    });

  const getUncertainReapAttempts: NonNullable<
    ThreadDetailSubscriptionRegistryShape["getUncertainReapAttempts"]
  > = (threadId) =>
    withThreadLock(
      threadId,
      Effect.sync(() => readUncertainAttemptsSync(threadId)),
    );

  const clearThread: NonNullable<ThreadDetailSubscriptionRegistryShape["clearThread"]> = (
    threadId,
  ) =>
    withThreadLock(
      threadId,
      Effect.gen(function* () {
        uncertainReapAttemptsByThread.delete(threadId);
        yield* Ref.update(state, (current) => {
          if (!current.has(threadId)) {
            return current;
          }
          const next = new Map(current);
          next.delete(threadId);
          return next;
        });
      }),
    );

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
        return Option.some(yield* fn(current, readUncertainAttemptsSync(threadId)));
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
    clearThread,
    runWhileUnsubscribed,
  } satisfies ThreadDetailSubscriptionRegistryShape;
});

export const ThreadDetailSubscriptionRegistryLive = Layer.effect(
  ThreadDetailSubscriptionRegistry,
  makeThreadDetailSubscriptionRegistry,
);
