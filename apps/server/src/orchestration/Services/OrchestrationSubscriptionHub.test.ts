import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  ThreadGroupId,
  TurnId,
  type OrchestrationEvent,
} from "@cafecode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vitest";
import {
  encodedJsonByteLength,
  PROVIDER_PIPELINE_POLICY,
} from "@cafecode/shared/providerPipelinePolicy";

import { doesOrchestrationEventAffectShell } from "../shellEventPolicy.ts";
import type { OrchestrationEngineShape } from "./OrchestrationEngine.ts";
import { makeOrchestrationSubscriptionHub } from "./OrchestrationSubscriptionHub.ts";

function makeEvent(input: {
  readonly sequence: number;
  readonly aggregateKind: "project" | "thread";
  readonly aggregateId: string;
}): OrchestrationEvent {
  return {
    sequence: input.sequence,
    eventId: EventId.make(`event-${input.sequence}`),
    type: "project.deleted",
    aggregateKind: input.aggregateKind,
    aggregateId:
      input.aggregateKind === "project"
        ? ProjectId.make(input.aggregateId)
        : ThreadId.make(input.aggregateId),
    occurredAt: "2026-07-16T00:00:00.000Z",
    commandId: CommandId.make(`command-${input.sequence}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId: ProjectId.make(input.aggregateId),
      deletedAt: "2026-07-16T00:00:00.000Z",
    },
  } as OrchestrationEvent;
}

function makeMessageEvent(input: {
  readonly sequence: number;
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly streaming: boolean;
}): OrchestrationEvent {
  return {
    sequence: input.sequence,
    eventId: EventId.make(`event-${input.sequence}`),
    type: "thread.message-sent",
    aggregateKind: "thread",
    aggregateId: ThreadId.make(input.threadId),
    occurredAt: "2026-07-16T00:00:00.000Z",
    commandId: CommandId.make(`command-${input.sequence}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: ThreadId.make(input.threadId),
      messageId: MessageId.make(input.messageId),
      role: "assistant",
      text: input.text,
      turnId: null,
      streaming: input.streaming,
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    },
  };
}

function makeSessionSetEvent(input: {
  readonly sequence: number;
  readonly threadId: string;
  readonly status: "idle" | "starting" | "running" | "ready" | "interrupted" | "stopped" | "error";
  readonly lastError?: string | null;
}): OrchestrationEvent {
  const threadId = ThreadId.make(input.threadId);
  return {
    sequence: input.sequence,
    eventId: EventId.make(`event-${input.sequence}`),
    type: "thread.session-set",
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: "2026-07-16T00:00:00.000Z",
    commandId: CommandId.make(`command-${input.sequence}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId,
      session: {
        threadId,
        status: input.status,
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: input.lastError ?? null,
        updatedAt: "2026-07-16T00:00:00.000Z",
      },
    },
  };
}

const yieldHub = Effect.forEach(Array.from({ length: 10 }), () => Effect.yieldNow, {
  discard: true,
});

describe("OrchestrationSubscriptionHub", () => {
  it("delivers organization changes to shell and exact detail subscriptions", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => Stream.empty,
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          yield* yieldHub;
          const detail = yield* Stream.runHead(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "thread", threadId: ThreadId.make("moving") },
            }),
          ).pipe(Effect.forkScoped);
          const shell = yield* Stream.runCollect(
            hub
              .eventsFrom({
                fromSequenceExclusive: 0,
                route: { kind: "shell" },
              })
              .pipe(Stream.take(2)),
          ).pipe(Effect.forkScoped);
          yield* yieldHub;
          const event = (sequence: number, id: string): OrchestrationEvent => ({
            ...makeEvent({ sequence, aggregateKind: "thread", aggregateId: id }),
            type: "thread.metadata-updated",
            payload: {
              threadId: ThreadId.make(id),
              groupId: ThreadGroupId.make("destination"),
              origin: {
                classification: "agent",
                source: "user",
                updatedAt: "2026-07-16T00:00:00.000Z",
              },
              updatedAt: "2026-07-16T00:00:00.000Z",
            },
          });
          yield* PubSub.publish(live, event(1, "other"));
          yield* PubSub.publish(live, event(2, "moving"));
          expect(Option.getOrThrow(yield* Fiber.join(detail))).toEqual(event(2, "moving"));
          expect(Array.from(yield* Fiber.join(shell))).toEqual([
            event(1, "other"),
            event(2, "moving"),
          ]);
        }),
      ),
    );
  });

  it("uses one durable tail read regardless of active subscription count", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let durableReadCount = 0;
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => {
              durableReadCount += 1;
              return Stream.empty;
            },
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });

          for (let index = 0; index < 10; index += 1) yield* Effect.yieldNow;
          const subscribers = yield* Effect.forEach(
            Array.from({ length: 32 }, (_, index) => index),
            () =>
              Stream.runHead(
                hub.eventsFrom({
                  fromSequenceExclusive: 0,
                  route: { kind: "shell" },
                }),
              ).pipe(Effect.forkScoped),
          );
          for (let index = 0; index < 10; index += 1) yield* Effect.yieldNow;

          expect((yield* hub.diagnosticsSnapshot).activeShellSubscriptions).toBe(32);
          expect(durableReadCount).toBe(1);
          yield* Effect.forEach(subscribers, Fiber.interrupt, { discard: true });
        }),
      ),
    );
  });

  it("replays an event from the bounded ring without another durable query", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let durableReadCount = 0;
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => {
              durableReadCount += 1;
              return Stream.empty;
            },
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          for (let index = 0; index < 10; index += 1) yield* Effect.yieldNow;
          yield* PubSub.publish(
            live,
            makeEvent({ sequence: 1, aggregateKind: "project", aggregateId: "project-1" }),
          );
          for (let index = 0; index < 10; index += 1) yield* Effect.yieldNow;

          const replayed = yield* Stream.runHead(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "shell" },
            }),
          );

          expect(Option.getOrThrow(replayed).sequence).toBe(1);
          expect(durableReadCount).toBe(1);
          expect((yield* hub.diagnosticsSnapshot).replayRingEvents).toBe(1);
        }),
      ),
    );
  });

  it("concatenates append-only deltas and preserves protected barriers", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => Stream.empty,
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          yield* yieldHub;
          const pull = yield* Stream.toPull(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "thread", threadId: ThreadId.make("thread-1") },
            }),
          );
          const initialPull = yield* Effect.forkChild(pull);
          yield* Effect.yieldNow;
          yield* PubSub.publish(
            live,
            makeMessageEvent({
              sequence: 1,
              threadId: "thread-1",
              messageId: "initial",
              text: "initial",
              streaming: false,
            }),
          );
          yield* Fiber.join(initialPull);

          for (const event of [
            makeMessageEvent({
              sequence: 2,
              threadId: "thread-1",
              messageId: "stream",
              text: "a",
              streaming: true,
            }),
            makeMessageEvent({
              sequence: 3,
              threadId: "thread-1",
              messageId: "stream",
              text: "latest-before-barrier",
              streaming: true,
            }),
            makeMessageEvent({
              sequence: 4,
              threadId: "thread-1",
              messageId: "protected",
              text: "protected",
              streaming: false,
            }),
            makeMessageEvent({
              sequence: 5,
              threadId: "thread-1",
              messageId: "stream",
              text: "after",
              streaming: true,
            }),
            makeMessageEvent({
              sequence: 6,
              threadId: "thread-1",
              messageId: "stream",
              text: "latest-after-barrier",
              streaming: true,
            }),
          ]) {
            yield* PubSub.publish(live, event);
          }
          yield* yieldHub;

          const delivered: OrchestrationEvent[] = [];
          for (let index = 0; index < 3; index += 1) {
            const chunk = yield* pull;
            const event = Array.from(chunk)[0];
            if (event !== undefined) delivered.push(event);
          }

          expect(delivered.map((event) => event.sequence)).toEqual([3, 4, 6]);
          expect(
            delivered.map((event) =>
              event.type === "thread.message-sent" ? event.payload.text : undefined,
            ),
          ).toEqual(["alatest-before-barrier", "protected", "afterlatest-after-barrier"]);
          expect((yield* hub.diagnosticsSnapshot).coalescedEventCount).toBe(2);
        }),
      ),
    );
  });

  it("disconnects one slow subscriber without preventing ring replay for a healthy one", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => Stream.empty,
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          yield* yieldHub;
          const slowPull = yield* Stream.toPull(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "thread", threadId: ThreadId.make("thread-slow") },
            }),
          );
          const initialPull = yield* Effect.forkChild(slowPull);
          yield* Effect.yieldNow;
          yield* PubSub.publish(
            live,
            makeMessageEvent({
              sequence: 1,
              threadId: "thread-slow",
              messageId: "message-1",
              text: "one",
              streaming: false,
            }),
          );
          yield* Fiber.join(initialPull);

          for (let sequence = 2; sequence <= 520; sequence += 1) {
            yield* PubSub.publish(
              live,
              makeMessageEvent({
                sequence,
                threadId: "thread-slow",
                messageId: `message-${sequence}`,
                text: `message ${sequence}`,
                streaming: false,
              }),
            );
          }
          yield* yieldHub;

          const diagnostics = yield* hub.diagnosticsSnapshot;
          expect(diagnostics.slowSubscriberCloseCount).toBe(1);
          expect(diagnostics.activeThreadSubscriptions).toBe(0);

          const healthyReplay = yield* hub
            .eventsFrom({
              fromSequenceExclusive: 510,
              route: { kind: "thread", threadId: ThreadId.make("thread-slow") },
            })
            .pipe(Stream.take(10), Stream.runCollect);
          expect(Array.from(healthyReplay, (event) => event.sequence)).toEqual([
            511, 512, 513, 514, 515, 516, 517, 518, 519, 520,
          ]);
        }),
      ),
    );
  });

  it("parks fallback tail polling while zero subscribers are connected and resumes on subscribe", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let durableReadCount = 0;
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => {
              durableReadCount += 1;
              return Stream.empty;
            },
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.millis(20),
          });

          yield* Effect.sleep(Duration.millis(80));
          expect(durableReadCount).toBe(1);

          const subscriber = yield* Stream.runHead(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "shell" },
            }),
          ).pipe(Effect.forkScoped);

          yield* Effect.sleep(Duration.millis(70));
          expect(durableReadCount).toBeGreaterThan(1);

          yield* Fiber.interrupt(subscriber);
          yield* yieldHub;
          const countAfterUnsubscribe = durableReadCount;
          yield* Effect.sleep(Duration.millis(80));
          expect(durableReadCount).toBeLessThanOrEqual(countAfterUnsubscribe + 1);
        }),
      ),
    );
  });

  effectIt.effect(
    "delivers replaceable events in strictly increasing sequence order (A, B, A -> B, A)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => Stream.empty,
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          yield* yieldHub;
          const pull = yield* Stream.toPull(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "shell" },
            }),
          );
          const initialPull = yield* Effect.forkChild(pull);
          yield* Effect.yieldNow;
          yield* PubSub.publish(
            live,
            makeEvent({ sequence: 1, aggregateKind: "project", aggregateId: "init" }),
          );
          yield* Fiber.join(initialPull);

          yield* PubSub.publish(
            live,
            makeSessionSetEvent({ sequence: 10, threadId: "thread-a", status: "starting" }),
          );
          yield* PubSub.publish(
            live,
            makeSessionSetEvent({ sequence: 11, threadId: "thread-b", status: "running" }),
          );
          yield* PubSub.publish(
            live,
            makeSessionSetEvent({ sequence: 12, threadId: "thread-a", status: "ready" }),
          );
          yield* yieldHub;

          const delivered: OrchestrationEvent[] = [];
          for (let index = 0; index < 2; index += 1) {
            const chunk = yield* pull;
            delivered.push(...Array.from(chunk));
          }

          expect(delivered.map((event) => event.sequence)).toEqual([11, 12]);
          expect(delivered.map((event) => event.aggregateId)).toEqual([
            ThreadId.make("thread-b"),
            ThreadId.make("thread-a"),
          ]);
          expect((yield* hub.diagnosticsSnapshot).coalescedEventCount).toBe(1);
        }),
      ),
  );

  effectIt.effect(
    "delivers coalesced appendable text in strictly increasing sequence order while preserving merged content",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => Stream.empty,
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          yield* yieldHub;
          const pull = yield* Stream.toPull(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "thread", threadId: ThreadId.make("thread-1") },
            }),
          );
          const initialPull = yield* Effect.forkChild(pull);
          yield* Effect.yieldNow;
          yield* PubSub.publish(
            live,
            makeMessageEvent({
              sequence: 1,
              threadId: "thread-1",
              messageId: "init",
              text: "init",
              streaming: false,
            }),
          );
          yield* Fiber.join(initialPull);

          yield* PubSub.publish(
            live,
            makeMessageEvent({
              sequence: 10,
              threadId: "thread-1",
              messageId: "msg-a",
              text: "hello ",
              streaming: true,
            }),
          );
          yield* PubSub.publish(
            live,
            makeMessageEvent({
              sequence: 11,
              threadId: "thread-1",
              messageId: "msg-b",
              text: "side-note",
              streaming: true,
            }),
          );
          yield* PubSub.publish(
            live,
            makeMessageEvent({
              sequence: 12,
              threadId: "thread-1",
              messageId: "msg-a",
              text: "world",
              streaming: true,
            }),
          );
          yield* yieldHub;

          const delivered: OrchestrationEvent[] = [];
          for (let index = 0; index < 2; index += 1) {
            const chunk = yield* pull;
            delivered.push(...Array.from(chunk));
          }

          expect(delivered.map((event) => event.sequence)).toEqual([11, 12]);
          expect(
            delivered.map((event) =>
              event.type === "thread.message-sent"
                ? { messageId: event.payload.messageId, text: event.payload.text }
                : undefined,
            ),
          ).toEqual([
            { messageId: MessageId.make("msg-b"), text: "side-note" },
            { messageId: MessageId.make("msg-a"), text: "hello world" },
          ]);
        }),
      ),
  );

  effectIt.effect(
    "never moves coalesced updates across a protected barrier and preserves monotonic sequences",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => Stream.empty,
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          yield* yieldHub;
          const pull = yield* Stream.toPull(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "shell" },
            }),
          );
          const initialPull = yield* Effect.forkChild(pull);
          yield* Effect.yieldNow;
          yield* PubSub.publish(
            live,
            makeEvent({ sequence: 1, aggregateKind: "project", aggregateId: "init" }),
          );
          yield* Fiber.join(initialPull);

          for (const event of [
            makeSessionSetEvent({ sequence: 10, threadId: "thread-a", status: "starting" }),
            makeSessionSetEvent({ sequence: 11, threadId: "thread-b", status: "starting" }),
            makeEvent({ sequence: 12, aggregateKind: "project", aggregateId: "protected-barrier" }),
            makeSessionSetEvent({ sequence: 13, threadId: "thread-a", status: "running" }),
            makeSessionSetEvent({ sequence: 14, threadId: "thread-b", status: "running" }),
            makeSessionSetEvent({ sequence: 15, threadId: "thread-a", status: "ready" }),
          ]) {
            yield* PubSub.publish(live, event);
          }
          yield* yieldHub;

          const delivered: OrchestrationEvent[] = [];
          for (let index = 0; index < 5; index += 1) {
            const chunk = yield* pull;
            delivered.push(...Array.from(chunk));
          }

          expect(delivered.map((event) => event.sequence)).toEqual([10, 11, 12, 14, 15]);
          expect((yield* hub.diagnosticsSnapshot).coalescedEventCount).toBe(1);
        }),
      ),
  );

  effectIt.effect(
    "releases superseded bytes accurately and returns queue accounting to zero after draining",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const live = yield* PubSub.unbounded<OrchestrationEvent>();
          const engine: OrchestrationEngineShape = {
            readEvents: () => Stream.empty,
            dispatch: () => Effect.die("unused"),
            retireThreadForHardDelete: () => Effect.die("unused"),
            purgeHardDeletedThread: () => Effect.die("unused"),
            diagnosticsSnapshot: Effect.die("unused"),
            streamDomainEvents: Stream.fromPubSub(live),
          };
          const hub = yield* makeOrchestrationSubscriptionHub({
            orchestrationEngine: engine,
            initialCursor: 0,
            pollInterval: Duration.hours(1),
          });
          yield* yieldHub;
          const pull = yield* Stream.toPull(
            hub.eventsFrom({
              fromSequenceExclusive: 0,
              route: { kind: "shell" },
            }),
          );
          const initialPull = yield* Effect.forkChild(pull);
          yield* Effect.yieldNow;
          yield* PubSub.publish(
            live,
            makeEvent({ sequence: 1, aggregateKind: "project", aggregateId: "init" }),
          );
          yield* Fiber.join(initialPull);

          // Queue a ~2.5 MiB replaceable event on thread-a, then another event
          // on thread-b, then replace thread-a with a tiny event. Releasing the
          // old ~2.5 MiB allows a subsequent ~2.5 MiB event on thread-c to fit
          // under the 4 MiB queue byte limit without closing the subscriber.
          const bigPadding = "x".repeat(
            Math.floor(PROVIDER_PIPELINE_POLICY.subscriptionQueueMaxBytes * 0.6),
          );
          const largeA = makeSessionSetEvent({
            sequence: 10,
            threadId: "thread-a",
            status: "error",
            lastError: bigPadding,
          });
          const smallB = makeSessionSetEvent({
            sequence: 11,
            threadId: "thread-b",
            status: "running",
          });
          const smallA = makeSessionSetEvent({
            sequence: 12,
            threadId: "thread-a",
            status: "ready",
          });
          const largeC = makeSessionSetEvent({
            sequence: 13,
            threadId: "thread-c",
            status: "error",
            lastError: bigPadding,
          });

          for (const event of [largeA, smallB, smallA, largeC]) {
            yield* PubSub.publish(live, event);
          }
          yield* yieldHub;

          const beforeDrain = yield* hub.diagnosticsSnapshot;
          expect(beforeDrain.slowSubscriberCloseCount).toBe(0);
          expect(beforeDrain.queuedEvents).toBe(3);
          expect(beforeDrain.queuedBytes).toBe(
            encodedJsonByteLength(smallB) +
              encodedJsonByteLength(smallA) +
              encodedJsonByteLength(largeC),
          );

          const delivered: OrchestrationEvent[] = [];
          for (let index = 0; index < 3; index += 1) {
            const chunk = yield* pull;
            delivered.push(...Array.from(chunk));
          }
          expect(delivered.map((event) => event.sequence)).toEqual([11, 12, 13]);

          const afterDrain = yield* hub.diagnosticsSnapshot;
          expect(afterDrain.queuedEvents).toBe(0);
          expect(afterDrain.queuedBytes).toBe(0);
          expect(afterDrain.slowSubscriberCloseCount).toBe(0);
        }),
      ),
  );
});

describe("shell live-work event admission", () => {
  const runtimeId = "00000000-0000-4000-8000-000000000321";
  const threadId = ThreadId.make("shell-work-thread");
  const activityEvent = (kind: string, payload: unknown): OrchestrationEvent => ({
    sequence: 1,
    eventId: EventId.make("shell-work-event"),
    type: "thread.activity-appended",
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: "2026-10-19T03:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId,
      activity: {
        id: EventId.make("shell-work-activity"),
        kind,
        tone: "info",
        summary: "Native work",
        turnId: TurnId.make("shell-work-root"),
        createdAt: "2026-10-19T03:00:00.000Z",
        payload,
      },
    },
  });

  it("forwards native child starts, progress and inactive retractions without inventing liveness", () => {
    const child = { taskId: "child", subagent: { threadId: "child", runtimeId, status: "active" } };
    for (const update of [
      activityEvent("task.started", child),
      activityEvent("task.progress", {
        ...child,
        subagent: { ...child.subagent, status: "waiting" },
      }),
      activityEvent("task.completed", {
        ...child,
        subagent: { ...child.subagent, status: "completed" },
      }),
      activityEvent("task.progress", { ...child, visibility: "ambient" }),
      activityEvent("tool.completed", { itemId: "tool", nativeWorkRuntimeId: runtimeId }),
    ])
      expect(doesOrchestrationEventAffectShell(update)).toBe(true);
  });

  it("does not refresh shell state for unbound, malformed or routine work-log activity", () => {
    for (const update of [
      activityEvent("task.started", {
        taskId: "unbound",
        subagent: { threadId: "child", status: "active" },
      }),
      activityEvent("task.started", {
        taskId: "invalid",
        subagent: { threadId: "child", runtimeId: "invalid", status: "active" },
      }),
      activityEvent("task.progress", {
        taskId: "codex-turn-start:root",
        nativeWorkRuntimeId: runtimeId,
      }),
      activityEvent("tool.progress", { itemId: "tool", text: "Routine output" }),
      activityEvent("runtime.warning", { recovery: "unrelated bookkeeping" }),
    ])
      expect(doesOrchestrationEventAffectShell(update)).toBe(false);
    expect(doesOrchestrationEventAffectShell(activityEvent("approval.requested", {}))).toBe(true);
    expect(doesOrchestrationEventAffectShell(activityEvent("user-input.resolved", {}))).toBe(true);
  });
});
