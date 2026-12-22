import {
  ApprovalRequestId,
  EventId,
  ProviderDriverKind,
  ProviderRuntimeEvent,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { readWorkLogOperationIdentity } from "@cafecode/shared/providerWorkLog";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { makeMuseTurnProjection } from "./events.ts";

const sessionId = "native-session";
const turnId = TurnId.make("native-turn");
const decodeEvent = Schema.decodeUnknownSync(ProviderRuntimeEvent);
function fixture() {
  let counter = 0;
  const projection = makeMuseTurnProjection({
    sessionId,
    turnId,
    base: () => ({
      eventId: EventId.make("event-" + ++counter),
      provider: ProviderDriverKind.make("muse"),
      threadId: ThreadId.make("chat"),
      createdAt: "2026-12-22T02:00:00.000Z",
    }),
  });
  let cursor = 0;
  const send = (method: string, params: Record<string, unknown>) => {
    const events = projection.project(method, {
      sessionId,
      viewCursor: "opaque-" + ++cursor,
      ...params,
    });
    for (const event of events) {
      expect(event.turnId).toBe(turnId);
      expect(event.raw).toBeUndefined();
      expect(decodeEvent(event)).toEqual(event);
    }
    return events;
  };
  return { ...projection, send };
}

const pendingId = (event: ProviderRuntimeEvent) => ApprovalRequestId.make(event.requestId!);
const item = {
  kind: "agentMessage",
  itemId: "reply",
  turnId,
  revision: 1,
  status: "inProgress",
  text: "",
};

describe("Muse ordered item projection", () => {
  it("streams the echo sequence and reconciles full snapshots without trimming or duplication", () => {
    const { send } = fixture();
    const delta = { itemId: "reply", delta: "  Echo", viewCursor: "v15:session:3.2" };
    const completed = { ...item, status: "completed", revision: 3, text: "  Echo\n  done.\n" };
    const events = [
      ...send("item/started", { item }),
      ...send("item/delta", delta),
      ...send("item/delta", delta),
      ...send("item/updated", { item: { ...item, revision: 2, text: "  Echo\n  " } }),
      ...send("item/updated", { item: { ...item, revision: 2, text: "  Echo\n  stale" } }),
      ...send("item/delta", { itemId: "reply", field: "text", delta: "done" }),
      ...send("item/completed", { item: completed }),
      ...send("item/completed", { item: { ...completed, revision: 4 } }),
      ...send("item/delta", { itemId: "reply", delta: "late" }),
    ];
    expect(events.flatMap((e) => (e.type === "content.delta" ? [e.payload.delta] : []))).toEqual([
      "  Echo",
      "\n  ",
      "done",
      ".\n",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "item.completed",
      itemId: "reply",
      payload: { itemType: "assistant_message", detail: completed.text },
    });
    expect(events).toHaveLength(5);
    expect(new Set(events.map((e) => e.eventId)).size).toBe(5);
  });

  it("keeps divergent completions out of streamed text and handles completion-only items", () => {
    const { send } = fixture();
    send("item/started", { item: { ...item, text: "already visible" } });
    const conflict = send("item/completed", {
      item: { ...item, revision: 2, status: "completed", text: "other reply" },
    });
    expect(conflict.map((e) => e.type)).toEqual(["item.completed", "runtime.warning"]);
    expect(conflict[0]?.payload).not.toHaveProperty("detail");
    const final = send("item/completed", {
      item: { ...item, itemId: "other", status: "completed", text: "recovered" },
    });
    expect(final).toMatchObject([
      { type: "content.delta", payload: { delta: "recovered" } },
      { type: "item.completed" },
    ]);
  });

  it("ignores foreign, malformed, hidden, user and unowned delta frames", () => {
    const { send, project } = fixture();
    for (const invalid of [null, [], "bad", {}, { sessionId, item: undefined }])
      expect(project("item/started", invalid)).toEqual([]);
    for (const patch of [
      { turnId: "other" },
      { revision: -1 },
      { kind: "reasoning" },
      { kind: "userMessage" },
      { kind: "subagent" },
      { itemId: "  " },
    ]) {
      expect(send("item/started", { item: { ...item, ...patch, text: "private" } })).toEqual([]);
    }
    expect(send("item/delta", { itemId: "reply", delta: "no owner" })).toEqual([]);
    send("item/started", { item });
    for (const patch of [
      { sessionId: "other" },
      { viewCursor: undefined },
      { turnId: "other" },
      { field: "summary.0" },
      { field: "output" },
      { delta: [] },
    ]) {
      expect(send("item/delta", { itemId: "reply", delta: "private", ...patch })).toEqual([]);
    }
    send("item/updated", { item: { ...item, revision: 2, kind: "reasoning" } });
    expect(send("item/delta", { itemId: "reply", field: "text", delta: "private" })).toEqual([]);
  });

  it("uses one Work Log identity and bounded safe progress for a noisy shell", () => {
    const { send } = fixture();
    const tool = {
      ...item,
      kind: "toolCall",
      tool: "bash",
      args: '{"command":"pwd","token":"private"}',
      modelVisibleContent: "private",
      text: "private",
    };
    const open = send("item/started", { item: tool });
    const progress = Array.from({ length: 40 }, () =>
      send("item/delta", { itemId: "reply", field: "output", delta: "private" }),
    ).flat();
    const update = send("item/updated", { item: { ...tool, revision: 2, statusLine: "Running" } });
    const end = send("item/completed", {
      item: {
        ...tool,
        revision: 3,
        status: "failed",
        visibleOutput: "private",
        failureReason: "private",
      },
    });
    const events = [...open, ...progress, ...update, ...end];
    expect(events.map((e) => e.type)).toEqual([
      "item.started",
      "item.updated",
      "item.updated",
      "item.completed",
    ]);
    expect(open[0]?.payload).toMatchObject({
      itemType: "command_execution",
      data: { command: "pwd" },
    });
    expect(end[0]?.payload).toMatchObject({ status: "failed" });
    expect(JSON.stringify(events)).not.toContain("private");
    for (const event of events) {
      const id = readWorkLogOperationIdentity({
        kind: event.type.replace("item.", "tool."),
        payload: { itemId: event.itemId, ...event.payload },
      });
      expect(id).toEqual({ kind: "tool", id: "reply" });
    }
  });

  it("presents only known tool fields and omits credentials and unparseable argument text", () => {
    const { send } = fixture();
    const submit = (tool: string, args: string) =>
      send("item/completed", {
        item: { ...item, kind: "toolCall", status: "completed", itemId: tool, tool, args },
      });
    const edit = submit("edit_file", '{"path":"src/app.ts","content":"private"}');
    expect(edit[0]?.payload).toMatchObject({
      itemType: "file_change",
      data: { path: "src/app.ts" },
    });
    const search = submit("web_search", '{"query":"cats","rawItem":"private"}');
    expect(search[0]?.payload).toMatchObject({ itemType: "web_search", detail: "cats" });
    const unsafe = submit("bash", '{"command":"export META_API_KEY=private"}');
    const unknown = submit("unknown", "malformed private");
    expect(JSON.stringify([edit, search, unsafe, unknown])).not.toContain("private");
  });
});

const approval = {
  turnId,
  itemId: "a",
  approvalId: "approve",
  currentRequirementId: { approvalId: "approve", sourceIndex: 0 },
  subject: { kind: "shell", command: "pwd | cat" },
  rawArgs: "private",
  availableChoices: [
    { choiceId: "choice-specific-a", decision: "approved", scope: "once" },
    { choiceId: "choice-specific-d", decision: "denied", scope: "once" },
    { choiceId: "never", decision: "approvedForSession", scope: "session" },
  ],
};
const question = {
  id: "q",
  header: "Pick",
  question: "Which one?",
  selection: { mode: "single" },
  options: [{ label: "alpha" }, { label: "beta" }],
};
const prompt = {
  turnId,
  itemId: "b",
  userInputId: "question",
  questions: [
    question,
    { ...question, id: "many", selection: { mode: "multiple", minSelections: 2 } },
  ],
};
const coords = { sessionId, viewCursor: "opaque" };

describe("Muse native attention", () => {
  it("acknowledges presentation once and targets only the displayed one-time approval stage", () => {
    const f = fixture();
    expect(f.send("approval/reviewing", approval)).toEqual([]);
    expect(f.send("approval/request", { ...approval, turnId: "other" })).toEqual([]);
    const [open] = f.send("approval/requested", approval);
    expect(open).toMatchObject({
      type: "request.opened",
      payload: { defaultToNo: true, suppressAlwaysAllowRule: true, detail: "Stage 1 · pwd | cat" },
    });
    expect(JSON.stringify(open)).not.toContain("private");
    expect(f.send("approval/request", approval)).toEqual([]);
    expect(f.canPresent("approval/request", { ...coords, ...approval })).toBe(true);
    const first = pendingId(open!);
    expect(f.decide(first, "acceptForSession")).toBeUndefined();
    expect(f.decide(first, "accept")).toEqual({
      method: "approval/decide",
      params: {
        sessionId,
        approvalId: "approve",
        choiceId: "choice-specific-a",
        requirementId: approval.currentRequirementId,
      },
    });
    expect(f.decide(first, "accept")).toBeUndefined();
    expect(f.hasPending()).toBe(true);
    const next = { ...approval, currentRequirementId: { approvalId: "approve", sourceIndex: 1 } };
    const events = f.send("approval/updated", {
      ...next,
      change: { kind: "stageResolved", requirementId: approval.currentRequirementId },
    });
    expect(events).toMatchObject([
      { type: "request.resolved", requestId: first },
      { type: "request.opened" },
    ]);
    const second = pendingId(events[1]!);
    expect(second).not.toBe(first);
    expect(f.send("approval/request", next)).toEqual([]);
    expect(f.send("approval/request", approval)).toEqual([]);
    expect(f.canPresent("approval/request", { ...coords, ...approval })).toBe(false);
    expect(f.decide(first, "decline")).toBeUndefined();
    expect(f.decide(second, "decline")?.params).toMatchObject({
      choiceId: "choice-specific-d",
      requirementId: next.currentRequirementId,
    });
    const result = { turnId, itemId: "a", approvalId: "approve", decision: "denied" };
    expect(f.send("approval/resolved", { ...result, itemId: "other" })).toEqual([]);
    expect(f.send("approval/resolved", result)).toMatchObject([
      { type: "request.resolved", requestId: second, payload: { decision: "decline" } },
    ]);
    expect(f.send("approval/requested", next)).toEqual([]);
    expect(f.hasPending()).toBe(false);
  });

  it("refuses unsupported, overlong, ambiguous and child approvals without leaking their payloads", () => {
    for (const patch of [
      { subject: { kind: "newFeature" } },
      { subagentOrigin: { childSessionId: "child" } },
      { subject: { kind: "shell", command: "private".repeat(30) } },
      { currentRequirementId: { approvalId: "other", sourceIndex: 0 } },
      { availableChoices: [...approval.availableChoices, ...approval.availableChoices] },
      { availableChoices: approval.availableChoices.slice(1) },
    ]) {
      const f = fixture();
      const params = { ...approval, ...patch };
      expect(f.send("approval/request", params)).toMatchObject([{ type: "runtime.warning" }]);
      expect(f.canPresent("approval/request", { ...params, ...coords })).toBe(false);
      expect(f.needsInterruption()).toBe(true);
      expect(f.hasPending()).toBe(false);
    }
  });

  it("revokes a pending click on stage replacement, cancellation, view gap and retirement", () => {
    const f = fixture();
    const id = pendingId(f.send("approval/request", approval)[0]!);
    const newId = pendingId(
      f.send("approval/request", {
        ...approval,
        currentRequirementId: { approvalId: "approve", sourceIndex: 1 },
      })[1]!,
    );
    expect(f.cancelApproval(id)).toBe(false);
    expect(f.cancelApproval(newId)).toBe(true);
    expect(f.decide(newId, "accept")).toBeUndefined();
    const input = pendingId(f.send("userInput/request", prompt)[0]!);
    expect(f.project("view/gap", { sessionId: "other" })).toEqual([]);
    expect(f.needsInterruption()).toBe(false);
    expect(f.project("view/gap", { sessionId, after: "x", next: "y" })).toMatchObject([
      { type: "runtime.warning" },
    ]);
    expect(f.answer(input, { q: "alpha", many: ["alpha", "beta"] })).toBeUndefined();
    expect(f.retire()).toMatchObject([
      { type: "request.resolved", requestId: newId },
      { type: "user-input.resolved", requestId: input, payload: { cancelled: true } },
    ]);
    expect(f.retire()).toEqual([]);
    expect(f.send("approval/request", approval)).toEqual([]);
    expect(f.hasPending()).toBe(false);
  });

  it("keeps callbacks beyond root completion and refuses later text and token observations", () => {
    const f = fixture();
    f.send("item/started", { item });
    const id = pendingId(f.send("userInput/request", prompt)[0]!);
    f.finishTurn();
    expect(f.hasPending()).toBe(true);
    expect(f.send("item/delta", { itemId: "reply", delta: "late" })).toEqual([]);
    expect(
      f.send("item/completed", {
        item: { ...item, status: "completed", text: "late", revision: 2 },
      }),
    ).toEqual([]);
    expect(f.send("session/contextUsage", { usedTokens: 350 })).toEqual([]);
    expect(f.answer(id, { q: "alpha", many: ["alpha", "beta"] })).toBeDefined();
    expect(
      f.send("userInput/settled", {
        userInputId: prompt.userInputId,
        outcome: "aborted",
        answers: [],
      }),
    ).toMatchObject([{ type: "user-input.resolved", requestId: id, payload: { cancelled: true } }]);
    expect(f.hasPending()).toBe(false);
  });

  it("withdraws decision authority on a conflicting choice or malformed stage change", () => {
    for (const update of [
      { approvalId: approval.approvalId, change: { kind: "stageResolved" } },
      {
        ...approval,
        change: { kind: "stageResolved" },
        currentRequirementId: { approvalId: "approve", sourceIndex: 1 },
      },
      {
        ...approval,
        change: { kind: "reviewCompleted" },
        subject: { kind: "shell", command: "different" },
      },
    ]) {
      const f = fixture();
      const id = pendingId(f.send("approval/request", approval)[0]!);
      expect(f.send("approval/updated", update)).toMatchObject([{ type: "runtime.warning" }]);
      expect(f.needsInterruption()).toBe(true);
      expect(f.decide(id, "accept")).toBeUndefined();
    }
  });

  it("validates exact single, multiple and custom answer shapes and waits for settlement", () => {
    const f = fixture();
    const [open] = f.send("userInput/request", prompt);
    const requestId = pendingId(open!);
    expect(open).toMatchObject({
      type: "user-input.requested",
      payload: { isBlocking: true, questions: [{ multiSelect: false }, { multiSelect: true }] },
    });
    expect(f.send("userInput/requested", prompt)).toEqual([]);
    expect(f.canPresent("userInput/request", { ...coords, ...prompt })).toBe(true);
    const valid = { q: "alpha", many: ["alpha", "beta"] };
    for (const invalid of [
      {},
      { ...valid, extra: "x" },
      { ...valid, q: "x".repeat(501) },
      { ...valid, many: ["alpha"] },
      { ...valid, many: ["beta", "beta"] },
      { ...valid, many: ["alpha", "unknown"] },
    ]) {
      expect(f.answer(requestId, invalid)).toBeUndefined();
    }
    expect(f.answer(requestId, valid, { q: "skipped" })).toBeUndefined();
    const answers = [
      { questionId: "q", selectedLabel: "alpha" },
      { questionId: "many", selectedLabels: valid.many },
    ];
    expect(f.answer(requestId, valid)).toEqual({
      method: "userInput/answer",
      params: { sessionId, userInputId: "question", answers },
    });
    expect(f.answer(requestId, valid)).toBeUndefined();
    expect(f.hasPending()).toBe(true);
    expect(
      f.send("userInput/settled", { userInputId: "other", outcome: "cancelled", answers: [] }),
    ).toEqual([]);
    expect(
      f.send("userInput/settled", { userInputId: "question", outcome: "answered", answers }),
    ).toMatchObject([{ type: "user-input.resolved", requestId, payload: { answers: valid } }]);
    expect(f.send("userInput/request", prompt)).toEqual([]);
    expect(f.hasPending()).toBe(false);
    const custom = pendingId(
      f.send("userInput/request", { ...prompt, userInputId: "custom", questions: [question] })[0]!,
    );
    expect(f.answer(custom, { q: "explanation" })?.params.answers).toEqual([
      { questionId: "q", freeText: "explanation" },
    ]);
  });

  it("refuses changed questions under an existing request identity and ignores late replies on timeout", () => {
    const f = fixture();
    const id = pendingId(f.send("userInput/request", prompt)[0]!);
    const conflict = { ...prompt, questions: [{ ...question, question: "Another question?" }] };
    expect(f.canPresent("userInput/request", { ...coords, ...conflict })).toBe(false);
    expect(f.send("userInput/requested", conflict)).toMatchObject([{ type: "runtime.warning" }]);
    expect(f.answer(id, { q: "alpha", many: ["alpha", "beta"] })).toBeUndefined();
    const g = fixture();
    const other = pendingId(g.send("userInput/request", prompt)[0]!);
    expect(
      g.send("userInput/settled", {
        userInputId: prompt.userInputId,
        outcome: "timedOut",
        answers: [],
      }),
    ).toMatchObject([{ type: "user-input.resolved", payload: { autoResolved: true } }]);
    expect(g.answer(other, { q: "alpha", many: ["alpha", "beta"] })).toBeUndefined();
  });
});

describe("Muse context and throughput", () => {
  const usage = {
    turnId,
    modelId: "muse-ember-1.1",
    promptTokens: 100,
    totalTokens: 120,
    usage: {
      inputTokens: 80,
      cachedTokens: 20,
      cacheReadTokens: 15,
      cacheWriteTokens: 5,
      outputTokens: 20,
      reasoningTokens: 4,
    },
    cumulative: { promptTokens: 300, outputTokens: 60, totalTokens: 360 },
  };
  it("keeps context occupancy separate and never bills resumed history or repeated cumulative totals", () => {
    const { send } = fixture();
    expect(
      send("session/contextUsage", { usedTokens: 95, windowTokens: 400, secret: "private" })[0]
        ?.payload,
    ).toEqual({ usage: { usedTokens: 95, maxTokens: 400 } });
    const [first] = send("session/tokenUsage", usage);
    expect(first).toMatchObject({
      type: "thread.usage-accounting.updated",
      payload: {
        revision: 1,
        completeness: "complete",
        models: [
          {
            model: usage.modelId,
            inputTokens: 100,
            outputTokens: 20,
            cachedInputTokens: 15,
            cacheWriteInputTokens: 5,
            reasoningOutputTokens: 4,
          },
        ],
      },
    });
    expect(send("session/tokenUsage", usage)).toEqual([]);
    const [next] = send("session/tokenUsage", {
      ...usage,
      cumulative: { promptTokens: 400, outputTokens: 80, totalTokens: 480 },
    });
    expect(next?.payload).toMatchObject({
      revision: 2,
      models: [{ inputTokens: 200, outputTokens: 40 }],
    });
    if (first?.type === "thread.usage-accounting.updated")
      expect(next?.payload).toMatchObject({ scopeId: first.payload.scopeId });
    expect(send("session/tokenUsage", usage)).toEqual([]);
    const [gap] = send("session/tokenUsage", {
      ...usage,
      cumulative: { promptTokens: 600, outputTokens: 120, totalTokens: 720 },
    });
    expect(gap?.payload).toMatchObject({ completeness: "partial", models: [{ inputTokens: 300 }] });
  });
  it("checks cache, reasoning and cumulative bounds for each completion even after valid usage", () => {
    const f = fixture();
    f.send("session/tokenUsage", usage);
    const next = {
      ...usage,
      cumulative: { promptTokens: 400, outputTokens: 80, totalTokens: 480 },
    };
    for (const patch of [
      { usage: { ...usage.usage, cacheReadTokens: 100 } },
      { usage: { ...usage.usage, reasoningTokens: 24 } },
      { cumulative: { promptTokens: 421, outputTokens: 59, totalTokens: 480 } },
    ])
      expect(f.send("session/tokenUsage", { ...next, ...patch })).toEqual([]);
    expect(f.send("session/tokenUsage", next)[0]?.payload).toMatchObject({
      revision: 2,
      completeness: "partial",
      models: [{ inputTokens: 200, outputTokens: 40 }],
    });
  });

  it("drops malformed counters, unexpected model IDs and foreign turns", () => {
    for (const patch of [
      { turnId: "other" },
      { modelId: null },
      { modelId: "/private" },
      { totalTokens: 1 },
      { promptTokens: -2 },
      { usage: { ...usage.usage, reasoningTokens: 21 } },
      { cumulative: { ...usage.cumulative, totalTokens: 1e27 } },
    ])
      expect(fixture().send("session/tokenUsage", { ...usage, ...patch })).toEqual([]);
  });
});
