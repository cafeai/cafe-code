import type { ThreadId } from "@cafecode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { PersistenceSqlError } from "../../persistence/Errors.ts";

export interface ThreadDetailSubscriptionSnapshot {
  readonly subscriberCount: number;
  readonly noSubscribersSinceMs: number | null;
}

export interface ThreadDetailSubscriptionLease {
  readonly commit: Effect.Effect<void>;
  readonly release: Effect.Effect<void>;
  readonly uncertainReapAttemptIds: ReadonlyArray<string>;
}

export interface ThreadDetailSubscriptionRegistryShape {
  readonly retain: (threadId: ThreadId) => Effect.Effect<void>;
  readonly release: (threadId: ThreadId) => Effect.Effect<void>;
  readonly snapshot: (threadId: ThreadId) => Effect.Effect<ThreadDetailSubscriptionSnapshot>;
  /**
   * Acquire a tentative subscription lease before validating/loading a thread.
   * Calling `commit` marks the thread as a real admitted subscription; releasing
   * an uncommitted lease removes entries created for missing/rejected threads
   * without leaving permanent map state or resetting an existing thread's timer.
   */
  readonly acquire?: (threadId: ThreadId) => Effect.Effect<ThreadDetailSubscriptionLease>;
  /**
   * Durably record a pending Codex idle-reap attempt BEFORE dispatching the
   * daemon RPC so both lost replies and backend restarts still fence it on
   * reopen, live turns, or subsequent reaper sweeps. Returns false for a
   * permanently deleted thread.
   */
  readonly recordUncertainReapAttempt?: (
    threadId: ThreadId,
    reapId: string,
  ) => Effect.Effect<boolean, PersistenceSqlError>;
  /** Durably clear a pending reap attempt once the daemon settled or fenced it. */
  readonly clearUncertainReapAttempt?: (
    threadId: ThreadId,
    reapId: string,
  ) => Effect.Effect<void, PersistenceSqlError>;
  /** Read pending reaps after any concurrent reap reservation has finished. */
  readonly getUncertainReapAttempts?: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
  /** Evict all in-memory subscription and pending-reap state for a permanently deleted thread. */
  readonly clearThread?: (threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Run `fn` while holding this thread's subscription lock only if it still
   * has zero subscribers. Concurrent `retain(threadId)` / `acquire(threadId)`
   * calls wait for `fn` to finish (or win the lock first, causing this call to
   * return `Option.none()`).
   */
  readonly runWhileUnsubscribed?: <A, E, R>(
    threadId: ThreadId,
    fn: (
      snapshot: ThreadDetailSubscriptionSnapshot,
      pendingReapIds: ReadonlyArray<string>,
    ) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
}

export class ThreadDetailSubscriptionRegistry extends Context.Service<
  ThreadDetailSubscriptionRegistry,
  ThreadDetailSubscriptionRegistryShape
>()("cafecode/orchestration/Services/ThreadDetailSubscriptionRegistry") {}
