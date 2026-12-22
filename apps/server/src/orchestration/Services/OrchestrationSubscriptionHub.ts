import {
  OrchestrationGetSnapshotError,
  type OrchestrationEvent,
  type ThreadId,
} from "@cafecode/contracts";
import {
  encodedJsonByteLength,
  PROVIDER_PIPELINE_POLICY,
} from "@cafecode/shared/providerPipelinePolicy";
import { setProviderSubscriptionDiagnostics } from "@cafecode/shared/providerPipelineDiagnostics";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { OrchestrationEngineShape } from "./OrchestrationEngine.ts";
import { classifyOutboundOrchestrationEvent } from "../outboundEventPolicy.ts";
import { doesOrchestrationEventAffectShell } from "../shellEventPolicy.ts";

export type OrchestrationSubscriptionRoute =
  | { readonly kind: "shell" }
  | { readonly kind: "thread"; readonly threadId: ThreadId };

export interface OrchestrationSubscriptionHubSnapshot {
  readonly cursor: number;
  readonly replayRingEvents: number;
  readonly replayRingBytes: number;
  readonly activeShellSubscriptions: number;
  readonly activeThreadSubscriptions: number;
  readonly queuedEvents: number;
  readonly queuedBytes: number;
  readonly tailReadCount: number;
  readonly tailEventCount: number;
  readonly slowSubscriberCloseCount: number;
  readonly durableCatchupCount: number;
  readonly coalescedEventCount: number;
}

export interface OrchestrationSubscriptionHubShape {
  readonly eventsFrom: (input: {
    readonly fromSequenceExclusive: number;
    readonly route: OrchestrationSubscriptionRoute;
  }) => Stream.Stream<OrchestrationEvent, OrchestrationGetSnapshotError>;
  readonly diagnosticsSnapshot: Effect.Effect<OrchestrationSubscriptionHubSnapshot>;
}

interface QueuedEvent {
  event: OrchestrationEvent;
  bytes: number;
  readonly coalescingKey: string | null;
}

interface Subscriber {
  readonly id: number;
  readonly route: OrchestrationSubscriptionRoute;
  // ES Set preserves insertion order with O(1) head peek, delete, and tail add,
  // so coalescing moves the updated entry to the tail without dead slots.
  readonly pending: Set<QueuedEvent>;
  queuedBytes: number;
  closed: boolean;
  overflowed: boolean;
  coalescingEpoch: number;
  readonly pendingCoalescible: Map<string, QueuedEvent>;
  wakeup: Deferred.Deferred<void> | null;
}

function appendStreamingMessageEvents(
  previous: OrchestrationEvent,
  current: OrchestrationEvent,
): OrchestrationEvent | undefined {
  if (
    previous.type !== "thread.message-sent" ||
    current.type !== "thread.message-sent" ||
    previous.payload.role !== "assistant" ||
    current.payload.role !== "assistant" ||
    !previous.payload.streaming ||
    !current.payload.streaming ||
    previous.aggregateId !== current.aggregateId ||
    previous.payload.messageId !== current.payload.messageId ||
    previous.payload.turnId !== current.payload.turnId
  ) {
    return undefined;
  }

  // Provider and orchestration streaming events carry append-only deltas, not
  // accumulated snapshots. Keep the latest cursor/event identity so replay can
  // resume after the merged entry, but concatenate every byte of visible text.
  return {
    ...current,
    payload: {
      ...current.payload,
      text: `${previous.payload.text}${current.payload.text}`,
      createdAt: previous.payload.createdAt,
    },
  };
}

function isThreadDetailEvent(event: OrchestrationEvent): boolean {
  return (
    event.type === "thread.message-sent" ||
    event.type === "thread.message.assistant-repair-applied" ||
    event.type === "thread.metadata-updated" ||
    event.type === "thread.proposed-plan-upserted" ||
    event.type === "thread.activity-appended" ||
    event.type === "thread.turn-diff-completed" ||
    event.type === "thread.reverted" ||
    event.type === "thread.session-set" ||
    event.type === "thread.follow-up-enqueued" ||
    event.type === "thread.follow-up-updated" ||
    event.type === "thread.follow-up-removed" ||
    event.type === "thread.follow-up-cleared" ||
    event.type === "thread.follow-up-dispatched" ||
    event.type === "thread.follow-up-blocked" ||
    event.type === "thread.follow-up-resumed"
  );
}

function eventMatchesRoute(
  event: OrchestrationEvent,
  route: OrchestrationSubscriptionRoute,
): boolean {
  if (route.kind === "thread") {
    return (
      event.aggregateKind === "thread" &&
      event.aggregateId === route.threadId &&
      isThreadDetailEvent(event)
    );
  }
  if (
    event.type === "thread.message-sent" &&
    event.payload.role === "assistant" &&
    event.payload.streaming
  ) {
    return false;
  }
  return doesOrchestrationEventAffectShell(event);
}

function subscriptionError(): OrchestrationGetSnapshotError {
  return new OrchestrationGetSnapshotError({
    message: "Subscription fell behind its bounded replay window; reload the snapshot",
    cause: "subscription-resync-required",
  });
}

export const makeOrchestrationSubscriptionHub = (options: {
  readonly orchestrationEngine: OrchestrationEngineShape;
  readonly initialCursor: number;
  readonly pollInterval?: Duration.Duration;
}): Effect.Effect<OrchestrationSubscriptionHubShape, never, Scope.Scope> =>
  Effect.gen(function* () {
    const orchestrationEngine = options.orchestrationEngine;
    const subscribers = new Map<number, Subscriber>();
    const replayRing: QueuedEvent[] = [];
    let replayRingBytes = 0;
    let cursor = Math.max(0, Math.trunc(options.initialCursor));
    let nextSubscriberId = 1;
    let tailReadCount = 0;
    let tailEventCount = 0;
    let slowSubscriberCloseCount = 0;
    let durableCatchupCount = 0;
    let coalescedEventCount = 0;

    const updateSubscriptionDiagnostics = (): void => {
      setProviderSubscriptionDiagnostics({
        cursor,
        replayRingEvents: replayRing.length,
        replayRingBytes,
        activeShellSubscribers: Array.from(subscribers.values()).filter(
          (subscriber) => subscriber.route.kind === "shell",
        ).length,
        activeThreadSubscribers: Array.from(subscribers.values()).filter(
          (subscriber) => subscriber.route.kind === "thread",
        ).length,
        durableTailReadCount: tailReadCount,
        durableEventCount: tailEventCount,
        catchupReadCount: durableCatchupCount,
        slowSubscriberCloseCount,
        coalescedEventCount,
      });
    };

    const notifySubscriber = (subscriber: Subscriber): void => {
      if (subscriber.wakeup === null) return;
      const wakeup = subscriber.wakeup;
      subscriber.wakeup = null;
      Deferred.doneUnsafe(wakeup, Effect.void);
    };

    const closeSubscriber = (subscriber: Subscriber, overflowed: boolean): void => {
      if (overflowed) subscriber.overflowed = true;
      subscriber.closed = true;
      subscriber.pending.clear();
      subscriber.queuedBytes = 0;
      subscriber.pendingCoalescible.clear();
      subscribers.delete(subscriber.id);
      notifySubscriber(subscriber);
    };

    const takeNextSubscriberEvent = (
      subscriber: Subscriber,
    ): Effect.Effect<OrchestrationEvent | undefined> =>
      Effect.suspend(() => {
        if (subscriber.closed) {
          return Effect.succeed(undefined);
        }
        const first = subscriber.pending.values().next().value;
        if (first !== undefined) {
          subscriber.pending.delete(first);
          subscriber.queuedBytes = Math.max(0, subscriber.queuedBytes - first.bytes);
          if (
            first.coalescingKey !== null &&
            subscriber.pendingCoalescible.get(first.coalescingKey) === first
          ) {
            subscriber.pendingCoalescible.delete(first.coalescingKey);
          }
          updateSubscriptionDiagnostics();
          return Effect.succeed(first.event);
        }
        if (subscriber.wakeup === null) {
          subscriber.wakeup = Deferred.makeUnsafe<void>();
        }
        const wakeup = subscriber.wakeup;
        return Deferred.await(wakeup).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (subscriber.wakeup === wakeup) {
                subscriber.wakeup = null;
              }
            }),
          ),
          Effect.andThen(takeNextSubscriberEvent(subscriber)),
        );
      });

    const publish = (event: OrchestrationEvent): Effect.Effect<void> =>
      Effect.sync(() => {
        if (event.sequence <= cursor) return;
        cursor = event.sequence;
        tailEventCount += 1;
        const bytes = encodedJsonByteLength(event);
        const queued = { event, bytes, coalescingKey: null } satisfies QueuedEvent;

        if (bytes <= PROVIDER_PIPELINE_POLICY.subscriptionReplayMaxBytes) {
          replayRing.push(queued);
          replayRingBytes += bytes;
          while (
            replayRing.length > PROVIDER_PIPELINE_POLICY.subscriptionReplayMaxEvents ||
            replayRingBytes > PROVIDER_PIPELINE_POLICY.subscriptionReplayMaxBytes
          ) {
            const removed = replayRing.shift();
            if (removed === undefined) break;
            replayRingBytes = Math.max(0, replayRingBytes - removed.bytes);
          }
        }

        for (const subscriber of Array.from(subscribers.values())) {
          if (!eventMatchesRoute(event, subscriber.route)) continue;
          const classification = classifyOutboundOrchestrationEvent(event);
          let coalescingKey =
            classification.kind === "protected"
              ? null
              : `${subscriber.coalescingEpoch}:${classification.key}`;
          const previous =
            coalescingKey === null ? undefined : subscriber.pendingCoalescible.get(coalescingKey);
          if (previous !== undefined) {
            const nextEvent =
              classification.kind === "appendable"
                ? appendStreamingMessageEvents(previous.event, event)
                : event;
            if (nextEvent !== undefined) {
              const nextBytes = encodedJsonByteLength(nextEvent);
              const nextQueuedBytes = subscriber.queuedBytes - previous.bytes + nextBytes;
              if (nextQueuedBytes > PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxBytes) {
                slowSubscriberCloseCount += 1;
                closeSubscriber(subscriber, true);
                continue;
              }
              subscriber.queuedBytes = nextQueuedBytes;
              previous.event = nextEvent;
              previous.bytes = nextBytes;
              // Move the coalesced entry to the tail so every subscriber always
              // receives strictly increasing sequence numbers.
              subscriber.pending.delete(previous);
              subscriber.pending.add(previous);
              coalescedEventCount += 1;
              notifySubscriber(subscriber);
              continue;
            }

            // A future appendable class that cannot be combined safely is a
            // protected barrier by default. Never fall back to overwriting it.
            coalescingKey = null;
          }
          if (
            subscriber.queuedBytes + bytes > PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxBytes ||
            subscriber.pending.size >= PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxEvents
          ) {
            slowSubscriberCloseCount += 1;
            closeSubscriber(subscriber, true);
            continue;
          }
          const subscriberEntry: QueuedEvent = { event, bytes, coalescingKey };
          subscriber.pending.add(subscriberEntry);
          subscriber.queuedBytes += bytes;
          if (coalescingKey !== null) {
            subscriber.pendingCoalescible.set(coalescingKey, subscriberEntry);
          } else {
            // Never move a later coalescible update across a protected event.
            subscriber.coalescingEpoch += 1;
          }
          notifySubscriber(subscriber);
        }
        updateSubscriptionDiagnostics();
      });

    const tailCursorRef = yield* Ref.make(cursor);
    const readAndAdvanceCursor = Ref.get(tailCursorRef).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          tailReadCount += 1;
        }),
      ),
      Effect.flatMap((fromSequence) =>
        Stream.runCollect(orchestrationEngine.readEvents(fromSequence)).pipe(
          Effect.map((chunk) => Array.from(chunk)),
        ),
      ),
      Effect.flatMap((events) =>
        Ref.modify(tailCursorRef, (currentSequence) => {
          const freshEvents = events.filter((event) => event.sequence > currentSequence);
          const nextSequence = freshEvents.at(-1)?.sequence ?? currentSequence;
          return [freshEvents, nextSequence] as const;
        }),
      ),
      Effect.catchCause((_cause) =>
        Effect.logWarning("shared orchestration tail read failed", {
          category: "orchestration-event-store-read-failed",
        }).pipe(Effect.as([] as OrchestrationEvent[])),
      ),
    );
    const liveStream = orchestrationEngine.streamDomainEvents.pipe(
      Stream.mapEffect((event) =>
        Ref.modify(tailCursorRef, (currentSequence) => {
          if (event.sequence <= currentSequence) {
            return [Option.none<OrchestrationEvent>(), currentSequence] as const;
          }
          return [Option.some(event), event.sequence] as const;
        }),
      ),
      Stream.flatMap((event) => (Option.isSome(event) ? Stream.make(event.value) : Stream.empty)),
    );
    const pollInterval = options.pollInterval ?? Duration.seconds(15);
    let subscriberWakeup: Deferred.Deferred<void> | null = null;
    const notifySubscribersActive = (): void => {
      if (subscriberWakeup === null) return;
      const wakeup = subscriberWakeup;
      subscriberWakeup = null;
      Deferred.doneUnsafe(wakeup, Effect.void);
    };
    const awaitActiveSubscriber = Effect.suspend(() => {
      if (subscribers.size > 0) return Effect.void;
      if (subscriberWakeup === null) {
        subscriberWakeup = Deferred.makeUnsafe<void>();
      }
      return Deferred.await(subscriberWakeup);
    });

    yield* liveStream.pipe(Stream.runForEach(publish), Effect.forkScoped);
    // Run one startup catch-up read, then park with zero SQLite wakeups while
    // no client is subscribed. When subscribers are active, liveStream delivers
    // in-process events immediately and this loop acts as a low-frequency safety
    // tail check.
    yield* Effect.gen(function* () {
      const initialEvents = yield* readAndAdvanceCursor;
      yield* Effect.forEach(initialEvents, publish, { discard: true });
      while (true) {
        yield* awaitActiveSubscriber;
        yield* Effect.sleep(pollInterval);
        if (subscribers.size === 0) continue;
        const events = yield* readAndAdvanceCursor;
        yield* Effect.forEach(events, publish, { discard: true });
      }
    }).pipe(Effect.forkScoped);

    const eventsFrom: OrchestrationSubscriptionHubShape["eventsFrom"] = (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscriber: Subscriber = {
            id: nextSubscriberId,
            route: input.route,
            pending: new Set(),
            queuedBytes: 0,
            closed: false,
            overflowed: false,
            coalescingEpoch: 0,
            pendingCoalescible: new Map(),
            wakeup: null,
          };
          nextSubscriberId += 1;

          const registration = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const capturedCursor = cursor;
              const oldestRingSequence = replayRing[0]?.event.sequence ?? capturedCursor + 1;
              const ringEvents = replayRing.filter(
                (entry) =>
                  entry.event.sequence > input.fromSequenceExclusive &&
                  entry.event.sequence <= capturedCursor &&
                  eventMatchesRoute(entry.event, input.route),
              );
              subscribers.set(subscriber.id, subscriber);
              notifySubscribersActive();
              updateSubscriptionDiagnostics();
              return { capturedCursor, oldestRingSequence, ringEvents };
            }),
            () =>
              Effect.sync(() => {
                closeSubscriber(subscriber, false);
                updateSubscriptionDiagnostics();
              }),
          );

          const needsDurableCatchup =
            input.fromSequenceExclusive < registration.oldestRingSequence - 1;
          if (needsDurableCatchup) durableCatchupCount += 1;
          updateSubscriptionDiagnostics();
          const replay = needsDurableCatchup
            ? orchestrationEngine.readEvents(input.fromSequenceExclusive).pipe(
                Stream.takeWhile((event) => event.sequence <= registration.capturedCursor),
                Stream.filter((event) => eventMatchesRoute(event, input.route)),
                Stream.mapError(
                  (cause) =>
                    new OrchestrationGetSnapshotError({
                      message: "Failed to catch up orchestration subscription",
                      cause,
                    }),
                ),
              )
            : Stream.fromIterable(registration.ringEvents.map((entry) => entry.event));

          const live = Stream.unfold(undefined, () =>
            takeNextSubscriberEvent(subscriber).pipe(
              Effect.map((event) =>
                event !== undefined ? ([event, undefined] as const) : undefined,
              ),
            ),
          );
          const overflowSignal = Stream.suspend(() =>
            subscriber.overflowed ? Stream.fail(subscriptionError()) : Stream.empty,
          );
          return Stream.concat(replay, Stream.concat(live, overflowSignal));
        }),
      );

    const diagnosticsSnapshot = Effect.sync((): OrchestrationSubscriptionHubSnapshot => {
      let queuedEvents = 0;
      let queuedBytes = 0;
      for (const subscriber of subscribers.values()) {
        queuedEvents += subscriber.pending.size;
        queuedBytes += subscriber.queuedBytes;
      }
      const snapshot = {
        cursor,
        replayRingEvents: replayRing.length,
        replayRingBytes,
        activeShellSubscriptions: Array.from(subscribers.values()).filter(
          (subscriber) => subscriber.route.kind === "shell",
        ).length,
        activeThreadSubscriptions: Array.from(subscribers.values()).filter(
          (subscriber) => subscriber.route.kind === "thread",
        ).length,
        queuedEvents,
        queuedBytes,
        tailReadCount,
        tailEventCount,
        slowSubscriberCloseCount,
        durableCatchupCount,
        coalescedEventCount,
      };
      updateSubscriptionDiagnostics();
      return snapshot;
    });

    return { eventsFrom, diagnosticsSnapshot };
  });
