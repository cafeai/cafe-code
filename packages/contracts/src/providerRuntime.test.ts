import { describe, expect, it } from "vitest";
import * as Schema from "effect/Schema";

import { OrchestrationSession } from "./orchestration.ts";
import { ProviderEvent } from "./provider.ts";
import {
  ItemLifecyclePayload,
  ProviderRuntimeEvent,
  RuntimeSubagentPresentation,
  UsageAccountingSnapshot,
  ProviderNativeRetryProgress,
  RuntimeWorkflowPresentation,
  isCodexNativeRetryWarningPayload,
} from "./providerRuntime.ts";

const decodeRuntimeEvent = Schema.decodeUnknownSync(ProviderRuntimeEvent);
const decodeAccountingSnapshot = Schema.decodeUnknownSync(UsageAccountingSnapshot);
const runtimeEventJson = Schema.fromJsonString(ProviderRuntimeEvent);
const encodeRuntimeEventJson = Schema.encodeSync(runtimeEventJson);
const decodeRuntimeEventJson = Schema.decodeUnknownSync(runtimeEventJson);
const lifecyclePayloadJson = Schema.fromJsonString(ItemLifecyclePayload);
const encodeLifecyclePayloadJson = Schema.encodeSync(lifecyclePayloadJson);
const decodeLifecyclePayloadJson = Schema.decodeUnknownSync(lifecyclePayloadJson);
const decodeLifecyclePayload = Schema.decodeUnknownSync(ItemLifecyclePayload);

// These are source-text fixtures, not display labels. Boundary whitespace,
// literal CRLF, Markdown indentation, UTF-16 surrogate pairs and lone units
// all contribute to the ingestion commitment and must survive both schema
// codec directions.
const exactItemDetails = [
  { label: "leading spaces", detail: "  The complete answer." },
  { label: "trailing spaces", detail: "I finished the work.  " },
  { label: "trailing newlines", detail: "Both entries remain.\n\n" },
  { label: "CRLF", detail: "\r\nThe first line.\r\nThe second line.\r\n" },
  { label: "tabs and indentation", detail: "\t    const answer = 42;\n\t" },
  { label: "surrogate pairs", detail: "  Both \uD83D\uDE80 and \uD83E\uDDEA remain.\r\n" },
  // A provider can expose lone units independently of well-formed Unicode.
  // JSON escaping must retain both units rather than replace them with U+FFFD.
  { label: "lone surrogate units", detail: "  High \uD83D and low \uDE80 remain.\r\n" },
  { label: "Unicode source", detail: "\u00a0\u3000日本語と e\u0301 remain.\u2003\n" },
];

describe("ItemLifecyclePayload source text", () => {
  it.each(exactItemDetails)("retains exact $label through object and JSON codecs", ({ detail }) => {
    const payload = { itemType: "assistant_message", detail } as const;
    expect(decodeLifecyclePayload(payload)).toEqual(payload);

    // Encode the original typed value independently of decoding: a lossy
    // encode transform can otherwise be hidden by a prior decode transform.
    const encoded = encodeLifecyclePayloadJson(payload);
    expect(JSON.parse(encoded)).toEqual(payload);
    expect(decodeLifecyclePayloadJson(encoded)).toEqual(payload);
  });

  it.each(["", " ", "\t\r\n", "\u00a0\u2003\u3000"])(
    "rejects empty or whitespace-only detail %j in both codec directions",
    (detail) => {
      const payload = { itemType: "assistant_message", detail } as const;
      expect(() => decodeLifecyclePayload(payload)).toThrow();
      expect(() => decodeLifecyclePayloadJson(JSON.stringify(payload))).toThrow();
      expect(() => encodeLifecyclePayloadJson(payload)).toThrow();
    },
  );

  it("still normalizes title without normalizing source detail", () => {
    const input = {
      itemType: "assistant_message",
      title: " \tAssistant message\r\n",
      detail: "  The complete answer.\r\n",
    } as const;
    const expected = { ...input, title: "Assistant message" };
    expect(decodeLifecyclePayload(input)).toEqual(expected);
    expect(JSON.parse(encodeLifecyclePayloadJson(input))).toEqual(expected);
    expect(decodeLifecyclePayloadJson(JSON.stringify(input))).toEqual(expected);
  });
});

describe("ProviderRuntimeEvent", () => {
  it("preserves an exact Muse steer receipt and rejects missing or foreign ownership", () => {
    const payload = {
      messageId: "message",
      intentSequence: 31,
      outcome: "submitted",
      nextTurn: true,
    };
    const event = {
      type: "turn.steer.muse-receipt",
      eventId: "receipt",
      threadId: "thread",
      provider: "muse",
      providerInstanceId: "muse-studio",
      subagentRuntimeId: "00000000-0000-4000-8000-000000000013",
      turnId: "active",
      createdAt: "2026-12-22T00:00:00.000Z",
      payload,
    };
    const decoded = decodeRuntimeEvent(event);
    expect(decodeRuntimeEventJson(encodeRuntimeEventJson(decoded))).toEqual(event);
    for (const overrides of [
      { provider: "codex" },
      { subagentRuntimeId: undefined },
      { turnId: undefined },
      { providerInstanceId: undefined },
      { payload: { ...payload, intentSequence: Number.MAX_SAFE_INTEGER + 1 } },
      { payload: { ...payload, outcome: "picked-up" } },
      { payload: { ...payload, outcome: "cancelled" } },
    ])
      expect(() => decodeRuntimeEvent({ ...event, ...overrides })).toThrow();
  });
  it("preserves exact Claude task history identity through object and JSON codecs", () => {
    const historySessionId = "00000000-0000-4000-8000-000000000961";
    const base = {
      eventId: "claude-history-task",
      provider: "claudeAgent",
      providerInstanceId: "claude_history_account",
      createdAt: "2026-10-11T00:00:00Z",
      threadId: "claude-history-parent",
      turnId: "claude-history-turn",
      subagentRuntimeId: "00000000-0000-4000-8000-000000000962",
    };
    const tasks = [
      { type: "task.started", payload: { taskId: "native-task" } },
      {
        type: "task.progress",
        payload: { taskId: "native-task", description: "Reviewing files" },
      },
      { type: "task.completed", payload: { taskId: "native-task", status: "completed" } },
      {
        type: "task.progress",
        payload: {
          taskId: `claude-turn-steer-processing:${"a".repeat(64)}`,
          description: "Claude began processing the submitted follow-up.",
          visibility: "ambient",
          usage: {
            provider: "claudeAgent",
            messageId: "native-initial-input",
            intentSequence: 37,
            deliveryKind: "turn-start",
            providerInstanceId: "claude_history_account",
            subagentRuntimeId: "00000000-0000-4000-8000-000000000962",
          },
        },
      },
    ];
    for (const task of tasks) {
      const legacy = { ...base, ...task };
      const current = { ...legacy, claudeSubagentHistorySessionId: historySessionId };
      for (const input of [legacy, current]) {
        // A task's root is ownership evidence, not a normalizable display
        // identifier. Check each codec independently so encode and decode
        // cannot agree on silently discarding the new private field.
        const decoded = decodeRuntimeEvent(input);
        expect(decoded).toEqual(input);
        expect(JSON.parse(encodeRuntimeEventJson(decoded))).toEqual(input);
        expect(decodeRuntimeEventJson(JSON.stringify(input))).toEqual(input);
        expect(decodeRuntimeEventJson(encodeRuntimeEventJson(decoded))).toEqual(input);
      }
      for (const claudeSubagentHistorySessionId of [
        "",
        "not-a-uuid",
        ` ${historySessionId}`,
        `${historySessionId} `,
        `\t${historySessionId}\r\n`,
        "00000000-0000-0000-8000-000000000961",
        "00000000-0000-4000-0000-000000000961",
        null,
        15,
        {},
        [],
      ]) {
        const invalid = { ...legacy, claudeSubagentHistorySessionId };
        expect(() => decodeRuntimeEvent(invalid)).toThrow();
        expect(() => decodeRuntimeEventJson(JSON.stringify(invalid))).toThrow();
      }
    }
  });

  it("admits only inert content-free native retry bookkeeping without invoking accessors", () => {
    const payload = {
      message: "Provider reconnecting",
      retrying: true,
      detail: { willRetry: true },
      nativeRetry: { observedCount: 12, timing: "unknown" },
    };
    expect(isCodexNativeRetryWarningPayload(payload)).toBe(true);
    expect(
      isCodexNativeRetryWarningPayload({
        ...payload,
        nativeRetry: { ...payload.nativeRetry, countLimited: true },
      }),
    ).toBe(true);
    const { nativeRetry: _retry, ...legacy } = payload;
    expect(isCodexNativeRetryWarningPayload(legacy)).toBe(true);
    const diagnosticSummary = {
      version: 1,
      status: "retry",
      subject: { kind: "subagent", id: "child-id", label: "Reviewer" },
      observedRetryCount: 12,
    };
    expect(
      isCodexNativeRetryWarningPayload({ ...payload, providerDiagnostic: diagnosticSummary }),
    ).toBe(true);
    expect(
      isCodexNativeRetryWarningPayload({
        ...payload,
        nativeRetry: { observedCount: 1_008, timing: "unknown", countLimited: true },
        providerDiagnostic: {
          ...diagnosticSummary,
          observedRetryCount: 1_008,
          countLimited: true,
        },
      }),
    ).toBe(true);
    for (const providerDiagnostic of [
      { ...diagnosticSummary, version: 2 },
      { ...diagnosticSummary, status: "error" },
      { ...diagnosticSummary, snapshot: { json: "private" } },
      { ...diagnosticSummary, observedRetryCount: 1_025 },
      { version: 1, status: "retry", subject: { kind: "root" }, countLimited: true },
      { ...diagnosticSummary, subject: { kind: "root", id: "forged" } },
      { ...diagnosticSummary, subject: { kind: "subagent", id: "x".repeat(513) } },
      {
        ...diagnosticSummary,
        subject: Object.defineProperty({}, "kind", {
          get() {
            throw new Error("Do not invoke");
          },
        }),
      },
    ])
      expect(isCodexNativeRetryWarningPayload({ ...payload, providerDiagnostic })).toBe(false);
    for (const malformed of [
      { ...payload, retrying: false },
      { ...payload, message: "Other warning" },
      { ...payload, detail: { willRetry: true, private: "must not qualify" } },
      { ...payload, nativeRetry: { observedCount: 12, timing: "guessed" } },
      { ...payload, nativeRetry: { ...payload.nativeRetry, countLimited: false } },
      { ...payload, nativeRetry: undefined },
      { ...payload, private: "unknown" },
      Object.create(payload),
    ])
      expect(isCodexNativeRetryWarningPayload(malformed)).toBe(false);
    let reads = 0;
    const accessor = Object.defineProperty({}, "message", {
      get() {
        reads += 1;
        return payload.message;
      },
    });
    expect(isCodexNativeRetryWarningPayload(accessor)).toBe(false);
    const detailAccessor = {
      ...payload,
      detail: Object.defineProperty({}, "willRetry", {
        get() {
          reads += 1;
          return true;
        },
      }),
    };
    expect(isCodexNativeRetryWarningPayload(detailAccessor)).toBe(false);
    expect(reads).toBe(0);
  });
  it("keeps bounded native retry observations separate from scheduling authority", () => {
    const decode = Schema.decodeUnknownSync(ProviderNativeRetryProgress);
    expect(decode({ observedCount: 12, timing: "unknown" })).toEqual({
      observedCount: 12,
      timing: "unknown",
    });
    expect(decode({ observedCount: 1024, timing: "unknown", countLimited: true })).toEqual({
      observedCount: 1024,
      timing: "unknown",
      countLimited: true,
    });
    for (const observedCount of [0, -1, 1.5, 1025, Number.MAX_SAFE_INTEGER, "12", null])
      expect(() => decode({ observedCount, timing: "unknown" })).toThrow();
    expect(() => decode({ observedCount: 12, timing: "scheduled" })).toThrow();
    expect(() => decode({ observedCount: 12, timing: "unknown", countLimited: false })).toThrow();
    const warning = {
      type: "runtime.warning",
      eventId: "retry-display",
      provider: "codex",
      providerInstanceId: "exact-account",
      createdAt: "2026-10-10T11:01:00Z",
      threadId: "thread-1",
      turnId: "root",
      payload: {
        message: "Provider reconnecting",
        detail: { willRetry: true },
        nativeRetry: { observedCount: 12, timing: "unknown" },
      },
    };
    expect(decodeRuntimeEventJson(encodeRuntimeEventJson(decodeRuntimeEvent(warning)))).toEqual(
      warning,
    );
    // Old providers have neither count nor native deadline and stay valid.
    expect(
      decodeRuntimeEvent({ ...warning, payload: { message: "Provider reconnecting" } }).payload,
    ).toEqual({ message: "Provider reconnecting" });
  });
  it("round trips content-free failed-root evidence and rejects permissive availability flags", () => {
    const input = {
      type: "turn.completed",
      eventId: "failed-root-evidence",
      provider: "codex",
      providerInstanceId: "exact-account",
      createdAt: "2026-10-10T11:01:00Z",
      threadId: "thread-1",
      turnId: "failed-root",
      payload: { state: "failed" },
    };
    expect(decodeRuntimeEvent(input).payload).toEqual({ state: "failed" });
    for (const category of ["server", "transport", "rate-limit", "response-limit"]) {
      const value = {
        ...input,
        payload: { state: "failed", codexTransientFailure: category, nativeContextAvailable: true },
      };
      const decoded = decodeRuntimeEvent(value);
      expect(decodeRuntimeEventJson(encodeRuntimeEventJson(decoded))).toEqual(value);
    }
    for (const payload of [
      { state: "failed", codexTransientFailure: "permanent" },
      { state: "failed", nativeContextAvailable: false },
      { state: "failed", nativeContextAvailable: "true" },
      { state: "failed", nativeContextAvailable: 1 },
    ])
      expect(() => decodeRuntimeEvent({ ...input, payload })).toThrow();
  });
  it("retains runtime identifier and title normalization while preserving exact detail", () => {
    const input = {
      type: "item.completed",
      eventId: " \tevent-exact-source\n",
      provider: " codex ",
      providerInstanceId: " source_fixture ",
      createdAt: "2026-10-08T00:00:00.000Z",
      threadId: " thread-exact-source\r\n",
      turnId: "\tturn-exact-source ",
      itemId: " item-exact-source\n",
      providerRefs: {
        providerTurnId: " native-turn ",
        providerItemId: "\tnative-item\r\n",
      },
      payload: {
        itemType: "assistant_message",
        title: "\tAssistant message\r\n",
        detail: "  The complete answer.\r\n",
      },
    };
    const expected = {
      ...input,
      eventId: "event-exact-source",
      provider: "codex",
      providerInstanceId: "source_fixture",
      threadId: "thread-exact-source",
      turnId: "turn-exact-source",
      itemId: "item-exact-source",
      providerRefs: { providerTurnId: "native-turn", providerItemId: "native-item" },
      payload: { ...input.payload, title: "Assistant message" },
    };
    const decoded = decodeRuntimeEvent(input);
    expect(decoded).toEqual(expected);
    expect(JSON.parse(encodeRuntimeEventJson(decoded))).toEqual(expected);
    expect(decodeRuntimeEventJson(JSON.stringify(input))).toEqual(expected);
  });

  it("bounds independent billing snapshots and rejects unsafe aggregate counts or identifiers", () => {
    const decode = decodeAccountingSnapshot;
    const model = {
      model: "claude-sonnet-5",
      inputTokens: 100,
      cachedInputTokens: 80,
      cacheWriteInputTokens: 10,
      outputTokens: 20,
      reasoningOutputTokens: 5,
    };
    const snapshot = {
      scopeId: "10000000-0000-4000-8000-000000000000",
      revision: 1,
      completeness: "complete",
      models: [model],
    };
    expect(decode(snapshot)).toEqual(snapshot);
    const openCode = {
      ...snapshot,
      models: [{ ...model, model: "openrouter/anthropic/claude-sonnet-5" }],
    };
    expect(decode(openCode)).toEqual(openCode);
    for (const invalid of [
      { ...snapshot, scopeId: "provider-account-id" },
      { ...snapshot, revision: Infinity },
      { ...snapshot, models: [model, model] },
      { ...snapshot, models: [{ ...model, cachedInputTokens: 101 }] },
      { ...snapshot, models: [{ ...model, model: "/private/account/path" }] },
      { ...snapshot, models: [{ ...model, model: "provider/../private" }] },
      // Separately safe input/output columns must also fit the processed total,
      // both within one row and when independent model rows are combined.
      { ...snapshot, models: [{ ...model, inputTokens: Number.MAX_SAFE_INTEGER }] },
      {
        ...snapshot,
        models: [
          { ...model, inputTokens: Number.MAX_SAFE_INTEGER - 120 },
          { ...model, model: "claude-haiku-4-5" },
        ],
      },
      {
        ...snapshot,
        models: [
          { ...model, outputTokens: Number.MAX_SAFE_INTEGER },
          { ...model, model: "claude-haiku-4-5", outputTokens: 1 },
        ],
      },
    ])
      expect(() => decode(invalid)).toThrow();
    expect(
      decodeRuntimeEvent({
        type: "thread.usage-accounting.updated",
        provider: "claudeAgent",
        threadId: "thread-1",
        eventId: "event-accounting-1",
        createdAt: "2026-09-05T00:00:00Z",
        payload: snapshot,
      }).type,
    ).toBe("thread.usage-accounting.updated");
  });

  it("enforces bounded structured subagent presentation text", () => {
    const baseEvent = {
      type: "task.started",
      eventId: "event-bounded-subagent",
      provider: "codex",
      createdAt: "2026-02-28T00:00:00.000Z",
      threadId: "thread-1",
      turnId: "turn-1",
      payload: {
        taskId: "child-1",
        subagent: {
          threadId: "x".repeat(512),
          historyId: "h".repeat(512),
          label: "l".repeat(96),
          path: "p".repeat(256),
          role: "r".repeat(80),
          objective: "o".repeat(240),
          status: "active",
        },
      },
    };

    expect(decodeRuntimeEvent(baseEvent).type).toBe("task.started");
    expect(() =>
      decodeRuntimeEvent({
        ...baseEvent,
        payload: {
          ...baseEvent.payload,
          subagent: { ...baseEvent.payload.subagent, threadId: "x".repeat(513) },
        },
      }),
    ).toThrow();
    expect(() =>
      decodeRuntimeEvent({
        ...baseEvent,
        payload: {
          ...baseEvent.payload,
          subagent: { ...baseEvent.payload.subagent, historyId: "h".repeat(513) },
        },
      }),
    ).toThrow();
    expect(() =>
      decodeRuntimeEvent({
        ...baseEvent,
        payload: {
          ...baseEvent.payload,
          subagent: { ...baseEvent.payload.subagent, objective: "o".repeat(241) },
        },
      }),
    ).toThrow();
  });

  it("keeps optional compaction observation outside native payload and allows legacy omission", () => {
    const observation = {
      version: 1,
      phase: "started",
      sourceOwner: { type: "root" },
      observedAt: "2026-10-15T00:00:01.000Z",
      order: 2,
      nativeTurnId: "turn",
      nativeItemId: "compaction",
      startObservedAt: "2026-10-15T00:00:01.000Z",
      rootOpeningRequests: { contextWindow: 800_000, autoCompactTokenLimit: 800_000 },
      lastReportedUsageBeforeStart: null,
      usageEvidence: "start-not-observed",
      evictedSourceCount: 0,
      evictedItemCount: 0,
      triggerReason: "unreported",
      accountingScope: "unreported",
      resolvedThreshold: null,
    };
    const native = {
      id: "event",
      kind: "notification",
      provider: "codex",
      threadId: "chat",
      createdAt: observation.observedAt,
      method: "item/started",
      taskOwner: observation.sourceOwner,
      payload: { item: { type: "contextCompaction" } },
    };
    expect(Schema.decodeUnknownSync(ProviderEvent)(native)).not.toHaveProperty(
      "codexCompactionObservation",
    );
    expect(
      Schema.decodeUnknownSync(ProviderEvent)({
        ...native,
        codexCompactionObservation: observation,
      }),
    ).toHaveProperty("codexCompactionObservation", observation);
    const runtime = {
      eventId: "event",
      type: "item.started",
      provider: "codex",
      threadId: "chat",
      turnId: "turn",
      createdAt: observation.observedAt,
      itemId: "compaction",
      payload: { itemType: "context_compaction", taskOwner: observation.sourceOwner },
    };
    expect(decodeRuntimeEvent(runtime).payload).not.toHaveProperty("codexCompactionObservation");
    expect(
      decodeRuntimeEvent({
        ...runtime,
        payload: { ...runtime.payload, codexCompactionObservation: observation },
      }).payload,
    ).toHaveProperty("codexCompactionObservation", observation);
  });

  it("roundtrips taskOwner across ProviderEvent and runtime lifecycle edges while preserving legacy omission", () => {
    const decodeEvent = Schema.decodeUnknownSync(ProviderEvent);
    const native = {
      id: "event",
      kind: "notification",
      provider: "codex",
      threadId: "chat",
      createdAt: "2026-10-14T00:00:00.000Z",
      method: "item/started",
      subagentRuntimeId: "00000000-0000-4000-8000-000000000001",
      payload: { item: { type: "contextCompaction" } },
    };
    expect(decodeEvent(native)).not.toHaveProperty("taskOwner");
    expect(decodeEvent({ ...native, taskOwner: { type: "child", id: "exact-child" } })).toEqual({
      ...native,
      taskOwner: { type: "child", id: "exact-child" },
    });
    expect(() => decodeEvent({ ...native, taskOwner: { type: "child", id: "" } })).toThrow();

    const baseRuntime = {
      eventId: "event",
      provider: "codex",
      threadId: "chat",
      turnId: "turn",
      createdAt: "2026-10-14T00:00:00.000Z",
      subagentRuntimeId: native.subagentRuntimeId,
    };
    for (const edge of [
      { type: "item.started", itemId: "item", payload: { itemType: "context_compaction" } },
      { type: "item.updated", itemId: "item", payload: { itemType: "context_compaction" } },
      {
        type: "item.completed",
        itemId: "item",
        payload: { itemType: "context_compaction", status: "completed" },
      },
      { type: "task.started", payload: { taskId: "task", taskType: "local_bash" } },
      { type: "task.progress", payload: { taskId: "task", description: "Working" } },
      { type: "task.completed", payload: { taskId: "task", status: "completed" } },
    ]) {
      const legacy = { ...baseRuntime, ...edge };
      expect(decodeRuntimeEvent(legacy).payload).not.toHaveProperty("taskOwner");
      const withOwner = {
        ...legacy,
        payload: { ...edge.payload, taskOwner: { type: "child", id: "exact-child" } },
      };
      expect(decodeRuntimeEventJson(encodeRuntimeEventJson(decodeRuntimeEvent(withOwner)))).toEqual(
        withOwner,
      );
      expect(() =>
        decodeRuntimeEvent({
          ...legacy,
          payload: { ...edge.payload, taskOwner: { type: "child", id: "bad\n" } },
        }),
      ).toThrow();
    }
  });

  it("validates subagent runtime generation UUIDs and allows explicit null only in projected sessions", () => {
    const runtimeId = "00000000-0000-4000-8000-000000000001";
    const decodePresentation = Schema.decodeUnknownSync(RuntimeSubagentPresentation);
    expect(decodePresentation({ threadId: "child", status: "active" })).toEqual({
      threadId: "child",
      status: "active",
    });
    expect(decodePresentation({ threadId: "child", status: "active", runtimeId })).toMatchObject({
      runtimeId,
    });
    for (const invalid of ["", "runtime-1", ` ${runtimeId}`, null, "x".repeat(512)]) {
      expect(() =>
        decodePresentation({ threadId: "child", status: "active", runtimeId: invalid }),
      ).toThrow();
    }
    const decodeSession = Schema.decodeUnknownSync(OrchestrationSession);
    const session = {
      threadId: "thread",
      status: "ready",
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-10-04T00:00:00.000Z",
    };
    expect(decodeSession({ ...session, subagentRuntimeId: null }).subagentRuntimeId).toBeNull();
    expect(decodeSession({ ...session, subagentRuntimeId: runtimeId }).subagentRuntimeId).toBe(
      runtimeId,
    );
  });

  it("rejects invalid RuntimeWorkflowPresentation bounds, duplicates and unsafe labels", () => {
    const decodeWorkflow = Schema.decodeUnknownSync(RuntimeWorkflowPresentation);
    const provenance = {
      runtimeId: "bdece619-7c30-4212-8b8d-bb546568e42e",
      providerInstanceId: "claude-a",
    };
    for (const snapshot of [
      { phases: [] },
      { agents: [] },
      { phases: [{ index: 1 }, { index: 1 }], agents: [] },
      { phases: [], agents: [{ index: 1 }, { index: 1 }] },
      {
        phases: Array.from({ length: 64 }, (_, i) => ({ index: i + 1 })),
        agents: Array.from({ length: 65 }, (_, i) => ({ index: i + 1 })),
      },
      { phases: [], agents: [{ index: 0 }] },
      { phases: [], agents: [{ index: 1, totalTokens: Number.MAX_SAFE_INTEGER + 1 }] },
      { phases: [], agents: [{ index: 1, durationMs: -1 }] },
      { phases: [], agents: [{ index: 1, status: "invented" }] },
    ]) {
      expect(() => decodeWorkflow({ ...provenance, ...snapshot })).toThrow();
    }
    for (const name of [
      "",
      " Name",
      "\nName",
      "Name\u202e",
      "/private/path",
      "C:\\private\\path",
      "https://example.com",
      "secret=value",
      "x".repeat(241),
    ]) {
      expect(() => decodeWorkflow({ ...provenance, name })).toThrow();
    }
  });
});
