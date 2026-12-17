import {
  EventId,
  ProviderDriverKind,
  ProviderRuntimeEvent,
  RuntimeTaskId,
  ThreadId,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  PROVIDER_PIPELINE_POLICY,
  type ProviderPipelinePolicy,
  utf8ByteLength,
} from "./providerPipelinePolicy.ts";
import { compactProviderRuntimeEvent } from "./providerRuntimeEventCompaction.ts";

const runtimeEventJson = Schema.fromJsonString(ProviderRuntimeEvent);
const encodeRuntimeEventJson = Schema.encodeSync(runtimeEventJson);
const decodeRuntimeEventJson = Schema.decodeUnknownSync(runtimeEventJson);

function policyWithMaxBytes(canonicalEventMaxBytes: number): ProviderPipelinePolicy {
  return {
    ...PROVIDER_PIPELINE_POLICY,
    canonicalEventMaxBytes,
  };
}

function assertValidCompactedEvent(
  result: ReturnType<typeof compactProviderRuntimeEvent>,
  maxBytes: number = PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes,
): string {
  const encoded = JSON.stringify(result.event);
  const encodedBytes = utf8ByteLength(encoded);

  expect(result.stats.compacted).toBe(true);
  expect(encodedBytes).toBeLessThanOrEqual(maxBytes);
  expect(result.event.compaction?.compactedEncodedBytes).toBe(encodedBytes);
  expect(result.stats.compactedEncodedBytes).toBe(encodedBytes);
  expect(result.event.compaction?.sha256).toMatch(/^[a-f0-9]{64}$/u);
  expect(encoded).not.toContain("\uFFFD");
  expect(encoded).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/iu);

  const schemaJson = encodeRuntimeEventJson(result.event);
  expect(utf8ByteLength(schemaJson)).toBeLessThanOrEqual(maxBytes);
  const roundTripped = decodeRuntimeEventJson(schemaJson);
  expect(roundTripped.eventId).toBe(result.event.eventId);
  expect(roundTripped.threadId).toBe(result.event.threadId);
  expect(roundTripped.type).toBe(result.event.type);
  return encoded;
}

function commandEvent(output: string): ProviderRuntimeEvent {
  return {
    eventId: EventId.make("event-large-command"),
    provider: ProviderDriverKind.make("codex"),
    threadId: ThreadId.make("thread-large-command"),
    createdAt: "2026-07-16T00:00:00.000Z",
    type: "item.completed",
    payload: {
      itemType: "command_execution",
      status: "completed",
      data: { command: "printf hello", aggregatedOutput: output },
    },
    raw: {
      source: "codex.app-server.notification",
      payload: { item: { result: { stdout: output } } },
    },
  };
}

function sixtyFourStringsRecord(length: number, char: string = "p"): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: 64 }, (_, index) => [`field_${index}`, char.repeat(length)]),
  );
}

describe("compactProviderRuntimeEvent", () => {
  it("keeps small events byte-for-byte unchanged", () => {
    const event = commandEvent("ok");
    const result = compactProviderRuntimeEvent(event);
    expect(result.event).toBe(event);
    expect(result.stats.compacted).toBe(false);
  });

  it("bounds multi-megabyte nested command output and preserves identity", () => {
    const event = commandEvent("🙂".repeat(1_100_000));
    const result = compactProviderRuntimeEvent(event);
    const encoded = assertValidCompactedEvent(result);

    expect(result.event.eventId).toBe(event.eventId);
    expect(result.event.threadId).toBe(event.threadId);
    expect(result.event.type).toBe("item.completed");
    expect(encoded).not.toContain("🙂".repeat(10_000));
  });

  it("does not split a surrogate pair at preview boundaries", () => {
    const event = commandEvent(`${"x".repeat(4_094)}\ud83d\ude42${"y".repeat(300_000)}`);
    const result = compactProviderRuntimeEvent(event);
    assertValidCompactedEvent(result);
    if (result.event.type !== "item.completed") throw new Error("unexpected event type");
    const data = result.event.payload.data as { aggregatedOutput: string };
    expect(data.aggregatedOutput).toBe(`${"x".repeat(4_094)}…`);
  });

  it("compacts raw.payload during aggressive fallback instead of reintroducing 12,000 raw chars (S21-001)", () => {
    const event: ProviderRuntimeEvent = {
      eventId: EventId.make("event-fallback-12k-raw"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-fallback-12k-raw"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
        data: sixtyFourStringsRecord(5_000),
      },
      raw: {
        source: "codex.app-server.notification",
        method: "item/completed",
        payload: { stdout: "r".repeat(12_000) },
      },
    };

    const result = compactProviderRuntimeEvent(event);
    assertValidCompactedEvent(result);

    expect(result.event.raw?.source).toBe("codex.app-server.notification");
    expect(result.event.raw?.method).toBe("item/completed");
    const rawPayload = result.event.raw?.payload as { stdout?: string } | undefined;
    expect(typeof rawPayload?.stdout).toBe("string");
    expect(rawPayload?.stdout?.length).toBeLessThanOrEqual(1_024);
    expect(rawPayload?.stdout?.endsWith("…")).toBe(true);
  });

  it("compacts raw.payload during aggressive fallback when raw has 300,000 chars instead of throwing (S21-001)", () => {
    const event: ProviderRuntimeEvent = {
      eventId: EventId.make("event-fallback-300k-raw"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-fallback-300k-raw"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
        data: sixtyFourStringsRecord(5_000),
      },
      raw: {
        source: "codex.app-server.notification",
        method: "item/completed",
        payload: { threadId: "native-thread-1", stdout: "r".repeat(300_000) },
      },
    };

    const result = compactProviderRuntimeEvent(event);
    assertValidCompactedEvent(result);

    expect(result.event.raw?.source).toBe("codex.app-server.notification");
    expect(result.event.raw?.method).toBe("item/completed");
    const rawPayload = result.event.raw?.payload as
      | { threadId?: string; stdout?: string }
      | undefined;
    expect(rawPayload?.threadId).toBe("native-thread-1");
    expect(rawPayload?.stdout?.length).toBeLessThanOrEqual(1_024);
    expect(rawPayload?.stdout?.endsWith("…")).toBe(true);
  });

  it("compacts raw-only oversized events when first pass exceeds canonicalEventMaxBytes", () => {
    const event: ProviderRuntimeEvent = {
      eventId: EventId.make("event-raw-only-wide"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-raw-only-wide"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
        data: { command: "echo ok", aggregatedOutput: "ok" },
      },
      raw: {
        source: "codex.app-server.notification",
        method: "item/completed",
        payload: sixtyFourStringsRecord(5_000, "z"),
      },
    };

    const result = compactProviderRuntimeEvent(event);
    assertValidCompactedEvent(result);

    if (result.event.type !== "item.completed") throw new Error("unexpected event type");
    expect(result.event.payload.data).toEqual({ command: "echo ok", aggregatedOutput: "ok" });
    expect(result.event.raw?.source).toBe("codex.app-server.notification");
    expect(result.event.raw?.method).toBe("item/completed");
  });

  it("progressively compacts deeply nested payloads that exceed the initial aggressive budget", () => {
    const nested = Object.fromEntries(
      Array.from({ length: 32 }, (_, keyIndex) => [
        `bucket_${keyIndex}`,
        Array.from({ length: 16 }, () => "a".repeat(2_000)),
      ]),
    );
    const event: ProviderRuntimeEvent = {
      eventId: EventId.make("event-nested-fanout"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-nested-fanout"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
        data: nested,
      },
      raw: {
        source: "codex.app-server.notification",
        method: "item/completed",
        payload: { stdout: "r".repeat(300_000) },
      },
    };

    const result = compactProviderRuntimeEvent(event);
    assertValidCompactedEvent(result);

    if (result.event.type !== "item.completed") throw new Error("unexpected event type");
    expect(result.event.payload.itemType).toBe("command_execution");
    expect(result.event.payload.status).toBe("completed");
    expect(result.event.raw?.source).toBe("codex.app-server.notification");
    expect(result.event.raw?.method).toBe("item/completed");
  });

  it("bounds non-ASCII multibyte strings and JSON-escaped control characters by UTF-8 bytes without splitting surrogates", () => {
    const multibytePayload = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [
        `entry_${index}`,
        {
          cjk: "漢".repeat(1_024),
          emoji: "🙂".repeat(600),
          escaped: "\u0000".repeat(1_024),
        },
      ]),
    );
    const defaultPolicyEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-non-ascii-default"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-non-ascii-default"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
        data: multibytePayload,
      },
      raw: {
        source: "codex.app-server.notification",
        method: "item/completed",
        payload: { stdout: "🙂".repeat(150_000), stderr: "漢".repeat(150_000) },
      },
    };

    const defaultResult = compactProviderRuntimeEvent(defaultPolicyEvent);
    assertValidCompactedEvent(defaultResult);

    const tightPolicy = policyWithMaxBytes(1_024);
    const tightEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-non-ascii-tight"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-non-ascii-tight"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "runtime.warning",
      payload: {
        message: `${"漢".repeat(3_000)}${"🙂".repeat(3_000)}`,
      },
      raw: {
        source: "codex.app-server.notification",
        method: "warning",
        payload: { detail: `${"🙂".repeat(3_000)}${"\u0000".repeat(3_000)}` },
      },
    };

    const tightResult = compactProviderRuntimeEvent(tightEvent, tightPolicy);
    assertValidCompactedEvent(tightResult, tightPolicy.canonicalEventMaxBytes);
    if (tightResult.event.type !== "runtime.warning") throw new Error("unexpected event type");
    expect(tightResult.event.payload.message.length).toBeGreaterThan(0);
    expect(tightResult.event.payload.message.endsWith("…")).toBe(true);
    expect(tightResult.event.raw?.source).toBe("codex.app-server.notification");
    expect(tightResult.event.raw?.method).toBe("warning");
  });

  it("bounds oversized nested object keys including non-ASCII and colliding prefixes", () => {
    const sharedPrefix = "漢".repeat(100_000);
    const previewCollisionKey = `${"漢".repeat(4_095)}…`;
    const event: ProviderRuntimeEvent = {
      eventId: EventId.make("event-huge-keys"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-huge-keys"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
        data: {
          [`${sharedPrefix}a`]: "first",
          [`${sharedPrefix}b`]: "second",
          [previewCollisionKey]: "third",
        },
      },
      raw: {
        source: "codex.app-server.notification",
        payload: {
          ["k".repeat(300_000)]: "raw-value",
        },
      },
    };

    const result = compactProviderRuntimeEvent(event);
    assertValidCompactedEvent(result);
    if (result.event.type !== "item.completed") throw new Error("unexpected event type");
    const compactedData = result.event.payload.data as Record<string, unknown>;
    expect(Object.keys(compactedData)).toHaveLength(3);
    expect(Object.values(compactedData)).toEqual(["first", "second", "third"]);
  });

  it("omits raw.payload while keeping raw metadata on tight budgets, and omits optional raw if raw.method itself is oversized", () => {
    const tightPolicy = policyWithMaxBytes(600);
    const omitPayloadEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-omit-raw-payload"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-omit-raw-payload"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "runtime.warning",
      payload: {
        message: "x".repeat(4_000),
      },
      raw: {
        source: "codex.app-server.notification",
        method: "warning",
        payload: { nested: "y".repeat(4_000), other: "z".repeat(4_000) },
      },
    };

    const omitPayloadResult = compactProviderRuntimeEvent(omitPayloadEvent, tightPolicy);
    assertValidCompactedEvent(omitPayloadResult, tightPolicy.canonicalEventMaxBytes);
    expect(omitPayloadResult.event.raw?.source).toBe("codex.app-server.notification");
    expect(omitPayloadResult.event.raw?.method).toBe("warning");
    expect(omitPayloadResult.event.raw?.payload).toBe("[raw payload omitted]");

    const oversizedMethodEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-oversized-raw-method"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-oversized-raw-method"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "runtime.warning",
      payload: {
        message: "keep canonical warning intact",
      },
      raw: {
        source: "codex.app-server.notification",
        method: "m".repeat(300_000),
        payload: { ok: true },
      },
    };

    const omitRawResult = compactProviderRuntimeEvent(oversizedMethodEvent);
    assertValidCompactedEvent(omitRawResult);
    if (omitRawResult.event.type !== "runtime.warning") throw new Error("unexpected event type");
    expect(omitRawResult.event.payload.message).toBe("keep canonical warning intact");
    expect(omitRawResult.event.raw).toBeUndefined();
  });

  it("preserves required event semantics and schema validity across structured event types", () => {
    const tightPolicy = policyWithMaxBytes(640);
    const taskEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-task-semantics"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-task-semantics"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "task.completed",
      payload: {
        taskId: RuntimeTaskId.make("task-owner-binding-1234567890"),
        status: "completed",
        visibility: "visible",
        summary: "s".repeat(10_000),
        usage: { huge: "u".repeat(10_000) },
      },
      raw: {
        source: "claude.sdk.message",
        payload: { raw: "r".repeat(10_000) },
      },
    };

    const taskResult = compactProviderRuntimeEvent(taskEvent, tightPolicy);
    assertValidCompactedEvent(taskResult, tightPolicy.canonicalEventMaxBytes);
    if (taskResult.event.type !== "task.completed") throw new Error("unexpected event type");
    expect(taskResult.event.payload.taskId).toBe(
      RuntimeTaskId.make("task-owner-binding-1234567890"),
    );
    expect(taskResult.event.payload.status).toBe("completed");
    expect(taskResult.event.payload.visibility).toBe("visible");

    const configuredEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-session-configured"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-session-configured"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "session.configured",
      payload: {
        config: sixtyFourStringsRecord(5_000),
      },
    };
    const configuredResult = compactProviderRuntimeEvent(configuredEvent, tightPolicy);
    assertValidCompactedEvent(configuredResult, tightPolicy.canonicalEventMaxBytes);
    if (configuredResult.event.type !== "session.configured") {
      throw new Error("unexpected event type");
    }
    expect(typeof configuredResult.event.payload.config).toBe("object");
    expect(configuredResult.event.payload.config).not.toBeNull();

    const planEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-plan-updated"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-plan-updated"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "turn.plan.updated",
      payload: {
        explanation: "e".repeat(50_000),
        plan: Array.from({ length: 100 }, (_, index) => ({
          step: `step-${index}-${"x".repeat(5_000)}`,
          status: index % 2 === 0 ? ("inProgress" as const) : ("completed" as const),
        })),
      },
    };
    const planResult = compactProviderRuntimeEvent(planEvent);
    assertValidCompactedEvent(planResult);
    if (planResult.event.type !== "turn.plan.updated") throw new Error("unexpected event type");
    expect(planResult.event.payload.plan.every((item) => typeof item === "object")).toBe(true);
    expect(planResult.stats.omittedArrayItems).toBeGreaterThan(0);

    const optionalUndefinedEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-undefined-props"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-undefined-props"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: undefined,
        detail: undefined,
        data: { aggregatedOutput: "x".repeat(300_000), optional: undefined },
      } as unknown as Extract<ProviderRuntimeEvent, { readonly type: "item.completed" }>["payload"],
    };
    const optionalResult = compactProviderRuntimeEvent(optionalUndefinedEvent);
    assertValidCompactedEvent(optionalResult);
    if (optionalResult.event.type !== "item.completed") throw new Error("unexpected event type");
    expect(optionalResult.event.payload.status).toBeUndefined();
    expect(optionalResult.event.payload.detail).toBeUndefined();
  });

  it("advances to a tighter stage when converged compaction metadata decimal width crosses canonicalEventMaxBytes", () => {
    const event: ProviderRuntimeEvent = {
      eventId: EventId.make("event-convergence-edge"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-convergence-edge"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "runtime.warning",
      payload: {
        message: "m".repeat(5_000),
      },
    };

    // Measure the exact Stage 1 size under a generous budget, then set
    // canonicalEventMaxBytes 2 bytes below the converged Stage 1 size so the
    // pre-convergence placeholder (0 -> 4 digits) would cross the ceiling.
    const stage1 = compactProviderRuntimeEvent(event, policyWithMaxBytes(4_999));
    const stage1Bytes = stage1.stats.compactedEncodedBytes;
    const boundaryPolicy = policyWithMaxBytes(stage1Bytes - 2);

    const result = compactProviderRuntimeEvent(event, boundaryPolicy);
    assertValidCompactedEvent(result, boundaryPolicy.canonicalEventMaxBytes);
  });

  it("throws RangeError on truly unrepresentable events without corrupting required identity or semantics", () => {
    const hugeEventIdEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("e".repeat(300_000)),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-unrepresentable-id"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "runtime.warning",
      payload: { message: "small" },
    };
    expect(() => compactProviderRuntimeEvent(hugeEventIdEvent)).toThrow(RangeError);

    const hugeTaskIdEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-huge-task-id"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-huge-task-id"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "task.started",
      payload: {
        taskId: RuntimeTaskId.make("t".repeat(300_000)),
      },
    };
    expect(() => compactProviderRuntimeEvent(hugeTaskIdEvent)).toThrow(RangeError);

    const impossibleBudgetEvent = commandEvent("x".repeat(1_000));
    expect(() =>
      compactProviderRuntimeEvent(impossibleBudgetEvent, policyWithMaxBytes(256)),
    ).toThrow(RangeError);

    const unrepresentableQuestionsEvent: ProviderRuntimeEvent = {
      eventId: EventId.make("event-unrepresentable-questions"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-unrepresentable-questions"),
      createdAt: "2026-07-16T00:00:00.000Z",
      type: "user-input.requested",
      payload: {
        questions: Array.from({ length: 12 }, (_, index) => ({
          id: `question-id-${index}`,
          header: `Header ${index}`,
          question: `Question ${index}?`,
          options: [{ label: "Yes", description: "Proceed" }],
          multiSelect: false,
        })),
      },
    };
    expect(() =>
      compactProviderRuntimeEvent(unrepresentableQuestionsEvent, policyWithMaxBytes(550)),
    ).toThrow(RangeError);
  });
});
