import type { ThreadId } from "@cafecode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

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
   * Record an uncertain (timed-out or interrupted) idle reap attempt while
   * holding `runWhileUnsubscribed`'s lock so a subsequent reopen joins/fences it.
   */
  readonly recordUncertainReapAttempt?: (
    threadId: ThreadId,
    attemptId: string,
  ) => Effect.Effect<void>;
  /** Clear an uncertain reap attempt once the daemon has joined/fenced it. */
  readonly clearUncertainReapAttempt?: (
    threadId: ThreadId,
    attemptId: string,
  ) => Effect.Effect<void>;
  /** Read any unresolved uncertain idle reap attempt ids for this thread. */
  readonly getUncertainReapAttempts?: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
  /**
   * Run `fn` while holding this thread's subscription lock only if it still
   * has zero subscribers. Concurrent `retain(threadId)` / `acquire(threadId)`
   * calls wait for `fn` to finish (or win the lock first, causing this call to
   * return `Option.none()`).
   */
  readonly runWhileUnsubscribed?: <A, E, R>(
    threadId: ThreadId,
    fn: (snapshot: ThreadDetailSubscriptionSnapshot) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
}

export class ThreadDetailSubscriptionRegistry extends Context.Service<
  ThreadDetailSubscriptionRegistry,
  ThreadDetailSubscriptionRegistryShape
>()("cafecode/orchestration/Services/ThreadDetailSubscriptionRegistry") {}
