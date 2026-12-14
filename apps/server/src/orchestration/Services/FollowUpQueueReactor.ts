/**
 * FollowUpQueueReactor - Durable server-side follow-up queue dispatch reactor.
 *
 * Watches orchestration domain events, provider runtime transitions, startup
 * queue state, and active client edit holds to dispatch queued follow-ups in
 * strict per-thread FIFO order without requiring an open client view.
 *
 * @module FollowUpQueueReactor
 */
import type { FollowUpQueueItemId, ThreadId } from "@cafecode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface FollowUpQueueReactorShape {
  /**
   * Start listening for domain/provider events and enqueue any persisted
   * queued follow-ups present on startup.
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /**
   * Resolves when the internal evaluation queue is empty and idle.
   */
  readonly drain: Effect.Effect<void>;

  /**
   * Recheck a thread after a SQL-only barrier clears. This only schedules an
   * ordinary coalesced evaluation. It carries no item or permission to send.
   */
  readonly requestEvaluation: (threadId: ThreadId) => Effect.Effect<void>;

  /**
   * Acquire or release a volatile edit hold for one WebSocket connection on a
   * thread's follow-up queue item. Releasing or switching a hold wakes the
   * thread so dispatch resumes automatically if idle.
   */
  readonly setEditHold: (
    connectionId: string,
    threadId: ThreadId,
    itemId: FollowUpQueueItemId | null,
  ) => Effect.Effect<void>;

  /**
   * Release every edit hold held by a disconnected WebSocket connection and
   * wake each affected thread.
   */
  readonly releaseConnectionEditHolds: (connectionId: string) => Effect.Effect<void>;

  /**
   * Drop any active edit holds for a permanently retired or deleted thread.
   */
  readonly clearThreadEditHolds: (threadId: ThreadId) => Effect.Effect<void>;

  /**
   * Check whether a different WebSocket connection currently holds a non-expired
   * edit lease on the given queued follow-up item.
   */
  readonly hasForeignEditHold?: (
    connectionId: string,
    threadId: ThreadId,
    itemId: FollowUpQueueItemId,
  ) => Effect.Effect<boolean>;

  /**
   * Check whether any WebSocket connection currently holds a non-expired
   * edit lease on the given queued follow-up item.
   */
  readonly hasActiveEditHold?: (
    threadId: ThreadId,
    itemId: FollowUpQueueItemId,
  ) => Effect.Effect<boolean>;
}

export class FollowUpQueueReactor extends Context.Service<
  FollowUpQueueReactor,
  FollowUpQueueReactorShape
>()("cafecode/orchestration/Services/FollowUpQueueReactor") {}
