import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";

import { ProviderRegistry } from "../Services/ProviderRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import {
  ProviderAccountRateLimitsReactorLive,
  providerAccountRateLimitUpdateFromEvent,
  providerAccountUsageRefreshInstanceFromEvent,
  providerAuthenticationRefusalInstanceFromEvent,
} from "./ProviderAccountRateLimitsReactor.ts";

const settle = Effect.forEach(Array.from({ length: 32 }), () => Effect.yieldNow, {
  discard: true,
});

function makeTurnEvent(input: {
  readonly type: "turn.started" | "turn.completed" | "turn.aborted";
  readonly provider: "axiom" | "codex" | "gemini" | "grok" | "claudeAgent" | "muse";
  readonly instanceId?: string;
  readonly eventId?: string;
}): ProviderRuntimeEvent {
  const base = {
    eventId: EventId.make(input.eventId ?? `evt-${input.type}`),
    provider: ProviderDriverKind.make(input.provider),
    ...(input.instanceId ? { providerInstanceId: ProviderInstanceId.make(input.instanceId) } : {}),
    threadId: ThreadId.make("thread-usage-refresh"),
    turnId: TurnId.make("turn-usage-refresh"),
    createdAt: "2026-08-16T15:00:00.000Z",
  };
  if (input.type === "turn.completed") {
    return { ...base, type: input.type, payload: { state: "completed" } };
  }
  if (input.type === "turn.aborted") {
    return { ...base, type: input.type, payload: { reason: "interrupted" } };
  }
  return { ...base, type: input.type, payload: {} };
}

describe("providerAccountRateLimitUpdateFromEvent", () => {
  it("routes a live Codex weekly rate-limit notification into the snapshot merge path", () => {
    const event = {
      eventId: EventId.make("evt-rate-limits"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId: ThreadId.make("thread-rate-limits"),
      createdAt: "2026-08-12T15:00:00.000Z",
      type: "account.rate-limits.updated",
      payload: {
        rateLimits: {
          rateLimits: {
            limitId: "codex",
            planType: "pro",
            primary: { usedPercent: 1, windowDurationMins: 10_080 },
            secondary: null,
          },
        },
      },
    } as ProviderRuntimeEvent;

    expect(providerAccountRateLimitUpdateFromEvent(event)).toEqual({
      kind: "snapshot",
      instanceId: ProviderInstanceId.make("codex"),
      checkedAt: event.createdAt,
      limitId: "codex",
      snapshot: {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 1, windowDurationMins: 10_080 },
      },
    });
  });

  it("preserves the original observation time on replayed Claude window events", () => {
    const event = {
      ...makeTurnEvent({ type: "turn.started", provider: "claudeAgent", instanceId: "work" }),
      type: "account.rate-limits.updated",
      payload: { rateLimits: { rateLimitType: "five_hour", utilization: 0.5 } },
    } satisfies ProviderRuntimeEvent;
    expect(providerAccountRateLimitUpdateFromEvent(event)).toMatchObject({
      kind: "window",
      instanceId: "work",
      checkedAt: event.createdAt,
      slot: "primary",
      window: { usedPercent: 50 },
    });
  });
});

describe("providerAuthenticationRefusalInstanceFromEvent", () => {
  const refusal = (input: {
    readonly provider?: string;
    readonly instanceId?: string;
    readonly createdAt?: string;
    readonly willRetry?: boolean;
  }): ProviderRuntimeEvent =>
    ({
      type: "runtime.error",
      eventId: EventId.make("evt-auth-refusal"),
      provider: ProviderDriverKind.make(input.provider ?? "codex"),
      ...(input.instanceId === undefined
        ? {}
        : { providerInstanceId: ProviderInstanceId.make(input.instanceId) }),
      threadId: ThreadId.make("thread-auth-refusal"),
      createdAt: input.createdAt ?? "2026-11-05T01:14:06.406Z",
      payload: { message: "rejected" },
      raw: {
        source: "codex.app-server.notification",
        method: "error",
        payload: {
          willRetry: input.willRetry ?? false,
          error: { message: "rejected", codexErrorInfo: "unauthorized" },
        },
      },
    }) as ProviderRuntimeEvent;
  const now = Date.parse("2026-11-05T01:14:10.000Z");

  it("forwards a fresh daemon-observed Codex refusal to its exact instance", () => {
    expect(
      providerAuthenticationRefusalInstanceFromEvent(refusal({ instanceId: "codex" }), now),
    ).toBe(ProviderInstanceId.make("codex"));
  });

  it("ignores replayed, retrying, unscoped and non-Codex observations", () => {
    expect(
      providerAuthenticationRefusalInstanceFromEvent(
        refusal({ instanceId: "codex", createdAt: "2026-11-05T00:00:00.000Z" }),
        now,
      ),
    ).toBeNull();
    expect(
      providerAuthenticationRefusalInstanceFromEvent(
        refusal({ instanceId: "codex", willRetry: true }),
        now,
      ),
    ).toBeNull();
    expect(providerAuthenticationRefusalInstanceFromEvent(refusal({}), now)).toBeNull();
    expect(
      providerAuthenticationRefusalInstanceFromEvent(
        refusal({ instanceId: "grok", provider: "grok" }),
        now,
      ),
    ).toBeNull();
  });
});

describe("providerAccountUsageRefreshInstanceFromEvent", () => {
  it("rechecks only the selected Muse instance on fresh usage hints or settlement, once per minute", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* PubSub.unbounded<ProviderRuntimeEvent>();
          const requests: string[] = [];
          const registry = Layer.mock(ProviderRegistry)({
            refreshInstance: (id, driver) =>
              Effect.sync(() => {
                requests.push(`${driver}/${id}`);
                return [];
              }),
          });
          yield* Layer.build(
            ProviderAccountRateLimitsReactorLive.pipe(
              Layer.provide(
                Layer.mock(ProviderService)({ streamEvents: Stream.fromPubSub(events) }),
              ),
              Layer.provide(registry),
            ),
          );
          yield* settle;
          const completion = {
            ...makeTurnEvent({ type: "turn.completed", provider: "muse", instanceId: "work" }),
            createdAt: DateTime.formatIso(yield* DateTime.now),
          };
          const hint = {
            ...completion,
            type: "account.rate-limits.updated",
            subagentRuntimeId: SubagentRuntimeId.make("43855856-6cf5-4e85-912b-00bb3f57c338"),
            payload: { rateLimits: { refresh: true } },
          } satisfies ProviderRuntimeEvent;
          yield* PubSub.publish(events, { ...hint, createdAt: "2020-01-01T00:00:00.000Z" });
          yield* PubSub.publish(events, { ...hint, payload: { rateLimits: { usedPercent: 50 } } });
          yield* settle;
          expect(requests).toEqual([]);
          yield* PubSub.publish(events, hint);
          yield* settle;
          expect(requests).toEqual(["muse/work"]);
          yield* PubSub.publish(events, completion);
          yield* PubSub.publish(events, {
            ...completion,
            providerInstanceId: ProviderInstanceId.make("personal"),
          });
          yield* settle;
          expect(requests).toEqual(["muse/work", "muse/personal"]);
        }),
      ),
    );
  });

  it("selects Codex, Gemini and Grok only after a terminal turn event", () => {
    expect(
      providerAccountUsageRefreshInstanceFromEvent(
        makeTurnEvent({ type: "turn.completed", provider: "grok", instanceId: "grok-work" }),
      ),
    ).toBe(ProviderInstanceId.make("grok-work"));
    expect(
      providerAccountUsageRefreshInstanceFromEvent(
        makeTurnEvent({ type: "turn.aborted", provider: "codex", instanceId: "codex-work" }),
      ),
    ).toBe(ProviderInstanceId.make("codex-work"));
    expect(
      providerAccountUsageRefreshInstanceFromEvent(
        makeTurnEvent({ type: "turn.completed", provider: "gemini", instanceId: "gemini-work" }),
      ),
    ).toBe(ProviderInstanceId.make("gemini-work"));
    expect(
      providerAccountUsageRefreshInstanceFromEvent(
        makeTurnEvent({ type: "turn.completed", provider: "axiom", instanceId: "axiom-work" }),
      ),
    ).toBe(ProviderInstanceId.make("axiom-work"));
    expect(
      providerAccountUsageRefreshInstanceFromEvent(
        makeTurnEvent({ type: "turn.started", provider: "grok", instanceId: "grok-work" }),
      ),
    ).toBeNull();
    expect(
      providerAccountUsageRefreshInstanceFromEvent(
        makeTurnEvent({
          type: "turn.completed",
          provider: "claudeAgent",
          instanceId: "claude-work",
        }),
      ),
    ).toBeNull();
    expect(
      providerAccountUsageRefreshInstanceFromEvent(
        makeTurnEvent({ type: "turn.completed", provider: "grok" }),
      ),
    ).toBeNull();
  });

  it("refreshes after settlement and throttles duplicate terminal events", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* PubSub.unbounded<ProviderRuntimeEvent>();
          const refreshedInstances = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
          const providerServiceLayer = Layer.mock(ProviderService)({
            streamEvents: Stream.fromPubSub(events),
          });
          const registryLayer = Layer.mock(ProviderRegistry)({
            refreshInstanceAccountUsage: (instanceId: ProviderInstanceId) =>
              Ref.update(refreshedInstances, (current) => [...current, instanceId]).pipe(
                Effect.as([]),
              ),
            updateProviderAccountRateLimits: () => Effect.void,
          });

          yield* Layer.build(
            ProviderAccountRateLimitsReactorLive.pipe(
              Layer.provide(providerServiceLayer),
              Layer.provide(registryLayer),
            ),
          );
          yield* settle;

          yield* PubSub.publish(
            events,
            makeTurnEvent({ type: "turn.started", provider: "grok", instanceId: "grok-work" }),
          );
          yield* settle;
          expect(yield* Ref.get(refreshedInstances)).toEqual([]);

          yield* PubSub.publish(
            events,
            makeTurnEvent({
              type: "turn.completed",
              provider: "grok",
              instanceId: "grok-work",
              eventId: "evt-completed-1",
            }),
          );
          yield* settle;
          expect(yield* Ref.get(refreshedInstances)).toEqual([
            ProviderInstanceId.make("grok-work"),
          ]);

          yield* PubSub.publish(
            events,
            makeTurnEvent({
              type: "turn.completed",
              provider: "grok",
              instanceId: "grok-work",
              eventId: "evt-completed-2",
            }),
          );
          yield* settle;
          expect(yield* Ref.get(refreshedInstances)).toEqual([
            ProviderInstanceId.make("grok-work"),
          ]);
        }),
      ),
    );
  });

  it("delegates Gemini terminal-turn throttling directly to the shared registry budget", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* PubSub.unbounded<ProviderRuntimeEvent>();
          const refreshedInstances = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
          const providerServiceLayer = Layer.mock(ProviderService)({
            streamEvents: Stream.fromPubSub(events),
          });
          const registryLayer = Layer.mock(ProviderRegistry)({
            refreshInstanceAccountUsage: (instanceId: ProviderInstanceId) =>
              Ref.update(refreshedInstances, (current) => [...current, instanceId]).pipe(
                Effect.as([]),
              ),
            updateProviderAccountRateLimits: () => Effect.void,
          });

          yield* Layer.build(
            ProviderAccountRateLimitsReactorLive.pipe(
              Layer.provide(providerServiceLayer),
              Layer.provide(registryLayer),
            ),
          );
          yield* settle;

          for (const eventId of ["evt-gemini-1", "evt-gemini-2"]) {
            yield* PubSub.publish(
              events,
              makeTurnEvent({
                type: "turn.completed",
                provider: "gemini",
                instanceId: "gemini-work",
                eventId,
              }),
            );
          }
          yield* settle;
          expect(yield* Ref.get(refreshedInstances)).toEqual([
            ProviderInstanceId.make("gemini-work"),
            ProviderInstanceId.make("gemini-work"),
          ]);
        }),
      ),
    );
  });
});
