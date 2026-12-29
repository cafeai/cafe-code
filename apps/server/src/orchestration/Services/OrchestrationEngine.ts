/**
 * OrchestrationEngineService - Service interface for orchestration command handling.
 *
 * Owns command validation/dispatch and in-memory read-model updates backed by
 * `OrchestrationEventStore` persistence. It does not own provider process
 * management or transport concerns (e.g. websocket request parsing).
 *
 * Uses Effect `Context.Service` for dependency injection. Command dispatch,
 * replay, and unknown-input decoding all return typed domain errors.
 *
 * @module OrchestrationEngineService
 */
import type {
  CommandId,
  IsoDateTime,
  OrchestrationCommand,
  OrchestrationEvent,
  ThreadGroupDeletionPreview,
  ThreadGroupId,
  ThreadId,
} from "@cafecode/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { OrchestrationDispatchError } from "../Errors.ts";
import type { OrchestrationThreadHardDeleteError } from "../Errors.ts";
import type { OrchestrationEventStoreError } from "../../persistence/Errors.ts";

/** Every supplied expectation must match at both permanent deletion barriers. */
export interface ThreadHardDeleteFence {
  readonly threadId: ThreadId;
  readonly expectedDeletedAt?: IsoDateTime | undefined;
  readonly expectedDeletionId?: CommandId | undefined;
}

/**
 * OrchestrationEngineShape - Service API for orchestration command and event flow.
 */
export interface OrchestrationEngineShape {
  /**
   * Replay persisted orchestration events from an exclusive sequence cursor.
   *
   * @param fromSequenceExclusive - Sequence cursor (exclusive).
   * @param limit - Optional bounded page size, including exact single-event reads.
   * @returns Stream containing ordered events.
   */
  readonly readEvents: (
    fromSequenceExclusive: number,
    limit?: number,
  ) => Stream.Stream<OrchestrationEvent, OrchestrationEventStoreError, never>;

  /**
   * Dispatch a validated orchestration command.
   *
   * @param command - Valid orchestration command.
   * @returns Effect containing the sequence of the persisted event.
   *
   * Dispatch is serialized through an internal queue and deduplicated via
   * command receipts.
   */
  readonly dispatch: (
    command: OrchestrationCommand,
  ) => Effect.Effect<{ sequence: number }, OrchestrationDispatchError, never>;

  /**
   * Read-only review of the last committed group subtree. A null result
   * (or an engine without review support) cannot start a sidebar delete.
   */
  readonly previewThreadGroupDeletion?: (
    groupId: ThreadGroupId,
  ) => Effect.Effect<ThreadGroupDeletionPreview | null>;

  /**
   * Commit to one permanent deletion before anything irreversible happens.
   * Providers and ingestion are fenced for the whole process lifetime before
   * the durable tombstone exists, so a restore accepted in between would bring
   * back a chat that can never run again. Once this resolves, the engine
   * refuses to restore the thread until its purge finishes. It fails without
   * reserving anything when the expected deletion no longer matches.
   *
   * Optional so narrow test doubles need not model permanent deletion.
   */
  readonly reserveThreadForHardDelete?: (
    input: ThreadHardDeleteFence,
  ) => Effect.Effect<void, OrchestrationThreadHardDeleteError, never>;

  /**
   * Serialize a permanent thread-identity fence behind all commands already
   * accepted by this engine. Once this resolves, later commands observe the
   * thread as absent and the database rejects stale cross-process writes.
   */
  readonly retireThreadForHardDelete: (
    input: ThreadHardDeleteFence,
  ) => Effect.Effect<void, OrchestrationThreadHardDeleteError, never>;

  /**
   * Purge the retired thread's durable rows through the same FIFO as normal
   * commands. The durable tombstone is intentionally retained.
   */
  readonly purgeHardDeletedThread: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<{ readonly deleted: true }, OrchestrationThreadHardDeleteError, never>;

  /**
   * Read the small in-memory command-processing counters used by diagnostics.
   *
   * This intentionally exposes only queue depth and aggregate command outcomes.
   * It does not expose command payloads, prompts, or provider request data.
   */
  readonly diagnosticsSnapshot: Effect.Effect<{
    readonly commandQueueDepth: number;
    readonly acceptedCommandCount: number;
    readonly rejectedCommandCount: number;
    readonly failedCommandCount: number;
    readonly commandReadModelSequence: number;
  }>;

  /**
   * Stream persisted domain events in dispatch order.
   *
   * This is a hot runtime stream (new events only), not a historical replay.
   */
  readonly streamDomainEvents: Stream.Stream<OrchestrationEvent>;
}

/**
 * OrchestrationEngineService - Service tag for orchestration engine access.
 *
 * @example
 * ```ts
 * const program = Effect.gen(function* () {
 *   const engine = yield* OrchestrationEngineService
 *   return yield* engine.dispatch(command)
 * })
 * ```
 */
export class OrchestrationEngineService extends Context.Service<
  OrchestrationEngineService,
  OrchestrationEngineShape
>()("cafecode/orchestration/Services/OrchestrationEngine/OrchestrationEngineService") {}
