import { hasAcpMarkdownNeighbor } from "../../lib/acpAssistantMarkdown";
import { describe, expect, it } from "vitest";
import {
  EventId,
  ProviderDriverKind,
  type MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type OrchestrationThreadActivity,
  type TurnId,
} from "@cafecode/contracts";
import {
  deriveTimelineEntries,
  deriveWorkLogEntries,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import {
  computeStableMessagesTimelineRows,
  withStreamingMessage,
  computeMessageDurationStart,
  deriveHistoricalWorkLogDisplayState,
  deriveMessagesTimelineRows,
  filterHistoricalWorkLogSummariesByPresence,
  preservesEarlierWorkLogPresence,
  findHistoricalWorkLogPresenceCandidates,
  mergeHistoricalSubagentEntries,
  normalizeCompactToolLabel,
  resolveAssistantMessageCopyState,
} from "./MessagesTimeline.logic";

describe("saved ACP Markdown fragments", () => {
  const turnId = "acp-markdown-turn" as TurnId;
  const family = "assistant:assistant:session-fixture:runtime:00000000-0000-4000-8000-000000000001";
  const stamp = (seconds: number) => `2026-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
  const assistant = (index: number, text: string) => ({
    role: "assistant" as const,
    id: `${family}:segment:${index}` as MessageId,
    turnId,
    text,
    streaming: false,
    createdAt: stamp(index * 2 - 1),
  });
  const tool = (index: number): WorkLogEntry => ({
    id: `acp-markdown-tool-${index}`,
    turnId,
    createdAt: stamp(index * 2),
    tone: "tool",
    label: "Ran command",
    itemType: "command_execution",
    toolCallId: `command-${index}`,
  });
  const deriveRows = (
    messages: Parameters<typeof deriveTimelineEntries>[0],
    tools: WorkLogEntry[],
    options: Partial<Parameters<typeof deriveMessagesTimelineRows>[0]> = {},
  ) =>
    deriveMessagesTimelineRows({
      timelineEntries: deriveTimelineEntries(messages, [], tools),
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
      ...options,
    });

  it("patches only the active assistant while preserving the positioned work and original snapshot", () => {
    const current = { ...assistant(2, "so"), streaming: true };
    const messages = [assistant(1, "done"), current];
    const rows = deriveRows(messages, [tool(1)]);
    const indices = new Map(rows.map((row, index) => [row.id, index]));
    const live = { ...current, text: "so far" };
    const next = withStreamingMessage(rows, indices, live);
    expect(next).toEqual(deriveRows([messages[0]!, live], [tool(1)]));
    expect(next[0]).toBe(rows[0]);
    expect(next[1]).toBe(rows[1]);
    expect(rows.at(-1)).toMatchObject({ message: { text: "so" } });
    expect(withStreamingMessage(rows, indices, { ...live, turnId: null })).toBe(rows);
    expect(withStreamingMessage(rows, indices, { ...live, streaming: false })).toBe(rows);
    expect(hasAcpMarkdownNeighbor(current.id, indices)).toBe(true);
    expect(hasAcpMarkdownNeighbor(current.id, new Map([[current.id, 0]]))).toBe(false);
  });

  it("repairs a link across multiple tool boundaries while preserving the canonical fork target and completion", () => {
    const fragments = [
      assistant(1, "**[Bridge](./Bri"),
      assistant(2, "dge.le"),
      assistant(3, "an)**"),
    ];
    const rows = deriveRows(fragments, [tool(1), tool(2)], {
      completionDividerAfterEntryId: fragments[2]!.id,
    });
    expect(rows.map((row) => row.kind)).toEqual(["message", "work", "completion-divider"]);
    const merged = rows[0]!;
    expect(merged).toMatchObject({
      id: fragments[0]!.id,
      displayMarkdown: "**[Bridge](./Bridge.lean)**",
      createdAt: fragments[0]!.createdAt,
    });
    if (merged.kind !== "message") throw new Error("Expected an assistant message");
    expect(merged.message).toBe(fragments[2]);
    expect(rows[1]).toMatchObject({ groupedEntries: [tool(1), tool(2)] });
  });

  it("uses exact intervening tool evidence from collapsed historical work", () => {
    const messages = [assistant(1, "Use `ver"), assistant(2, "ify`.")];
    const historicalSummary = {
      turnId,
      isHistoricalTurn: true,
      previewEntries: [tool(1)],
      snapshotEntryCount: 1,
    };
    const rows = deriveRows(messages, [], {
      historicalWorkLogSummariesByTurnId: new Map([[turnId, historicalSummary]]),
    });
    expect(rows.map((row) => row.kind)).toEqual(["historical-work", "message"]);
    expect(rows[1]).toMatchObject({ displayMarkdown: "Use `verify`." });
    const partial = deriveRows(messages, [], {
      historicalWorkLogSummariesByTurnId: new Map([
        [turnId, { ...historicalSummary, snapshotEntryCount: 2 }],
      ]),
    });
    expect(partial.filter((row) => row.kind === "message").map((row) => row.message)).toEqual(
      messages,
    );
  });

  it("leaves plain or unproved fragments and separate message ownership intact", () => {
    const first = assistant(1, "**A continuing");
    const second = assistant(2, " response**");
    const ordinaryTool = tool(1);
    const cases: ReadonlyArray<{
      messages: Parameters<typeof deriveTimelineEntries>[0];
      work: WorkLogEntry[];
    }> = [
      { messages: [assistant(1, "First."), assistant(2, "Second.")], work: [ordinaryTool] },
      {
        messages: [assistant(1, "~A continuing"), assistant(2, " response~")],
        work: [ordinaryTool],
      },
      { messages: [assistant(1, "```sh\nfirst\n"), assistant(2, "second")], work: [ordinaryTool] },
      { messages: [assistant(1, "![Saved](image.png) **A"), second], work: [ordinaryTool] },
      { messages: [first, second], work: [] },
      { messages: [first, assistant(3, second.text)], work: [ordinaryTool] },
      { messages: [first, { ...second, turnId: "other-turn" as TurnId }], work: [ordinaryTool] },
      {
        messages: [first, second],
        work: [{ ...ordinaryTool, turnId: "other-turn" as TurnId }],
      },
      { messages: [first, second], work: [{ ...ordinaryTool, requestKind: "command" }] },
      {
        messages: [
          first,
          { ...assistant(2, "User steer"), id: "acp-user-steer" as MessageId, role: "user" },
          second,
        ],
        work: [ordinaryTool],
      },
    ];
    for (const { messages, work } of cases) {
      const rows = deriveRows(messages, work);
      expect(rows.filter((row) => row.kind === "message").map((row) => row.message)).toEqual(
        messages,
      );
      expect(rows.some((row) => row.kind === "message" && row.displayMarkdown !== undefined)).toBe(
        false,
      );
    }
  });
});

describe("MCP question resolution notices", () => {
  it("keeps exact MCP questions and responses visible without promoting intents or unrelated payloads", () => {
    const turnId = "question-turn" as TurnId;
    const resolved = (
      id: string,
      action: "answered" | "skipped" | "cleared",
      sequence: number,
      items: unknown[],
    ): OrchestrationThreadActivity => ({
      id: EventId.make(id),
      turnId,
      createdAt: `2026-01-01T00:00:${String(sequence).padStart(2, "0")}Z`,
      sequence,
      kind: "mcp.question.resolved",
      tone: "info",
      summary: "Private unrelated activity wording",
      payload: {
        version: 2,
        source: "mcp",
        action,
        questionCount: items.length,
        items,
        rawProviderFields: "Private unrelated provider payload",
      },
    });
    const answeredItems = [
      {
        question: {
          id: "details",
          header: "Details",
          question: "Which exact text?\nKeep <b>literal markup</b>.",
        },
        answer: "  Exact answer\n第二行  ",
      },
      {
        question: { id: "choices", header: "Choices", question: "Which two values?" },
        answer: ["First", "Second"],
      },
    ];
    const answered = resolved("mcp-answered", "answered", 1, answeredItems);
    // Inline questions have no native header and use the ordinary provider
    // input limit, not the smaller native callback response byte budget.
    const asyncItems = [
      {
        question: { id: "inline:0", header: "", question: "Which inline answer?" },
        answer: "文".repeat(23_000),
      },
    ];
    const skippedItems = [
      {
        question: { id: "later", header: "Later", question: "Which question was skipped?" },
        disposition: "skipped",
      },
    ];
    const clearedItems = [
      {
        question: { id: "dismiss", header: "Dismiss", question: "Which question was cleared?" },
        disposition: "dismissed",
      },
    ];
    const invalid = (id: string, payload: unknown): OrchestrationThreadActivity => ({
      ...answered,
      id: EventId.make(id),
      sequence: 5,
      // Positive legacy evidence follows the four distinct current receipts.
      // Timeline presentation uses the activity timestamp, not just sequence.
      createdAt: "2026-01-01T00:00:05Z",
      payload,
    });
    let accessorCalls = 0;
    const accessorItem = { question: answeredItems[0]!.question };
    Object.defineProperty(accessorItem, "answer", {
      get: () => {
        accessorCalls += 1;
        return "Do not run";
      },
    });
    const activities = [
      answered,
      { ...answered },
      resolved("mcp-skipped", "skipped", 2, skippedItems),
      resolved("mcp-cleared", "cleared", 3, clearedItems),
      resolved("mcp-inline", "answered", 4, asyncItems),
      invalid("mcp-legacy", { version: 1, source: "mcp", action: "answered", questionCount: 1 }),
      invalid("mcp-unknown-action", {
        version: 2,
        source: "mcp",
        action: "approved",
        questionCount: 2,
        items: answeredItems,
      }),
      invalid("mcp-future-version", {
        version: 3,
        source: "mcp",
        action: "answered",
        questionCount: 2,
        items: answeredItems,
      }),
      invalid("mcp-wrong-source", {
        version: 2,
        source: "native",
        action: "answered",
        questionCount: 2,
        items: answeredItems,
      }),
      invalid("mcp-wrong-count", {
        version: 2,
        source: "mcp",
        action: "answered",
        questionCount: 1,
        items: answeredItems,
      }),
      invalid("mcp-duplicate-question", {
        version: 2,
        source: "mcp",
        action: "answered",
        questionCount: 2,
        items: [answeredItems[0], answeredItems[0]],
      }),
      invalid("mcp-conflicting-response", {
        version: 2,
        source: "mcp",
        action: "answered",
        questionCount: 1,
        items: [{ ...answeredItems[0], disposition: "skipped" }],
      }),
      invalid("mcp-accessor", {
        version: 2,
        source: "mcp",
        action: "answered",
        questionCount: 1,
        items: [accessorItem],
      }),
      invalid("mcp-answer-character-limit", {
        version: 2,
        source: "mcp",
        action: "answered",
        questionCount: 1,
        items: [
          { ...answeredItems[0], answer: "a".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1) },
        ],
      }),
      invalid("mcp-receipt-byte-limit", {
        version: 2,
        source: "mcp",
        action: "answered",
        questionCount: 6,
        items: Array.from({ length: 6 }, (_, index) => ({
          question: { id: `long-${index}`, header: "Long", question: "文".repeat(60_000) },
          answer: "Yes",
        })),
      }),
      { ...answered, id: EventId.make("native-impostor"), kind: "user-input.resolved" },
      {
        ...answered,
        id: EventId.make("mcp-dispatch-only"),
        kind: "mcp.question.response-requested",
      },
    ];
    const work = deriveWorkLogEntries(activities, turnId);
    expect(work.some((entry) => entry.id === answered.id)).toBe(false);
    const entries = deriveTimelineEntries([], [], work, [], activities);
    const rows = deriveMessagesTimelineRows({
      timelineEntries: entries,
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    });
    const notices = rows.filter((row) => row.kind === "question-resolution");
    expect(notices.map((row) => [row.action, row.questionCount, row.items])).toEqual([
      ["answered", 2, answeredItems],
      ["skipped", 1, skippedItems],
      ["cleared", 1, clearedItems],
      ["answered", 1, asyncItems],
      ["answered", 1, null],
    ]);
    expect(accessorCalls).toBe(0);
    expect(JSON.stringify(notices)).not.toContain("Private unrelated");
  });
});

describe("optional subagent limit notices", () => {
  const message = {
    id: "accepted-policy-message" as MessageId,
    role: "user" as const,
    text: "Continue the synthetic task",
    turnId: null as TurnId | null,
    createdAt: "2026-01-01T00:00:01.000Z",
    streaming: false,
  };
  const warning = (payload: unknown): OrchestrationThreadActivity => ({
    id: EventId.make("unconfirmed-policy-notice"),
    turnId: null,
    sequence: 43,
    createdAt: "2026-01-01T00:00:02.000Z",
    kind: "provider.subagent-limit.not-applied",
    tone: "info",
    summary: "Private received summary",
    payload,
  });
  const payload = {
    version: 1,
    reason: "support-unconfirmed",
    fallback: "current-provider-policy",
    requestedLimit: 12,
    messageId: message.id,
    intentSequence: 42,
    detail: "Private native error and provider configuration",
  };

  it("keeps one public notice beside its accepted message after a successful turn starts", () => {
    const activity = warning(payload);
    // Ordinary-tail and retained-notice overlap must not duplicate a warning.
    const activities = [activity, { ...activity }];
    for (const turnId of [null, "successfully-started-turn" as TurnId]) {
      const work = deriveWorkLogEntries(activities, turnId ?? undefined);
      expect(work).toEqual([]);
      const entries = deriveTimelineEntries([{ ...message, turnId }], [], work, [], activities);
      const rows = deriveMessagesTimelineRows({
        timelineEntries: entries,
        completionDividerAfterEntryId: null,
        isWorking: turnId !== null,
        activeTurnStartedAt: turnId === null ? null : "2026-01-01T00:00:03.000Z",
        revertTurnCountByUserMessageId: new Map(),
      });
      const notices = rows.filter((row) => row.kind === "subagent-limit-warning");
      expect(notices).toEqual([
        {
          id: "subagent-limit-warning:unconfirmed-policy-notice",
          kind: "subagent-limit-warning",
          createdAt: activity.createdAt,
          turnId: null,
          requestedLimit: 12,
        },
      ]);
      expect(rows.some((row) => row.kind === "work" || row.kind === "completion-divider")).toBe(
        false,
      );
      expect(JSON.stringify(notices)).not.toContain("Private");
    }
    // A remote composer's wall clock may be ahead of the server. The exact
    // later durable sequence admits the notice; wall time only positions it
    // after its accepted message and never supplies causal/adoption evidence.
    const skewed = { ...activity, createdAt: "2026-01-01T00:00:00.000Z" };
    const skewedEntries = deriveTimelineEntries([message], [], [], [], [skewed]);
    expect(skewedEntries.map((entry) => entry.kind)).toEqual(["message", "subagent-limit-warning"]);
    expect(skewedEntries.at(-1)).toMatchObject({
      kind: "subagent-limit-warning",
      requestedLimit: 12,
      createdAt: message.createdAt,
    });
  });

  it("does not promote malformed, foreign or uncorrelated policy data into conversation text", () => {
    let getterCalls = 0;
    const accessor = { ...payload };
    Object.defineProperty(accessor, "requestedLimit", {
      get() {
        getterCalls += 1;
        throw new Error("Private accessor must not execute");
      },
    });
    const inherited = Object.assign(Object.create({ reason: payload.reason }), payload);
    delete inherited.reason;
    const activities = [
      ...[
        { ...payload, version: 2 },
        { ...payload, reason: "native-default-applied" },
        { ...payload, fallback: "provider-default" },
        { ...payload, requestedLimit: 0 },
        { ...payload, requestedLimit: 65 },
        { ...payload, requestedLimit: 1.5 },
        { ...payload, messageId: "foreign-message" },
        { ...payload, intentSequence: 43 },
        accessor,
        inherited,
      ].map((value, index) => ({ ...warning(value), id: EventId.make(`invalid-policy-${index}`) })),
      { ...warning(payload), id: EventId.make("wrong-policy-kind"), kind: "runtime.warning" },
      {
        ...warning(payload),
        id: EventId.make("wrong-policy-turn"),
        turnId: "foreign-turn" as TurnId,
      },
      ...[undefined, 41, 42].map((sequence, index) => ({
        ...warning(payload),
        id: EventId.make(`unconfirmed-policy-order-${index}`),
        sequence,
      })),
    ];
    const work = deriveWorkLogEntries(activities, undefined);
    const notices = deriveTimelineEntries([message], [], work, [], activities).filter(
      (entry) => entry.kind === "subagent-limit-warning",
    );
    expect(notices).toEqual([]);
    expect(work.some((entry) => entry.id.startsWith("invalid-policy-"))).toBe(false);
    expect(getterCalls).toBe(0);
  });
});

describe("mergeHistoricalSubagentEntries", () => {
  it("preserves current native confirmation against separately paged older-runtime completion", () => {
    const current = {
      id: "child-row",
      createdAt: "2026-01-01T00:00:01Z",
      label: "Worker",
      tone: "info" as const,
      subagent: {
        id: "child",
        label: "Worker",
        status: "active" as const,
        runtimeId: "runtime-new",
        startedAt: "2026-01-01T00:00:01Z",
        lifecycleRevision: "sequence:1:9:child-row",
      },
    };
    const old = {
      ...current,
      subagent: {
        ...current.subagent,
        status: "completed" as const,
        runtimeId: "runtime-old",
        completedAt: "2026-01-01T00:00:02Z",
        lifecycleRevision: "sequence:2:9:child-row",
      },
    };
    const runtime = { subagentRuntimeId: "runtime-new", orchestrationStatus: "ready" as const };
    for (const entries of [
      mergeHistoricalSubagentEntries([current], [old], runtime),
      mergeHistoricalSubagentEntries([old], [current], runtime),
    ]) {
      expect(entries[0]?.subagent.status).toBe("active");
      expect(entries[0]?.subagent.completedAt).toBeUndefined();
    }
  });

  it("refreshes the same lifecycle edge when current runtime evidence changes", () => {
    const entry = {
      id: "same-row",
      createdAt: "2026-01-01T00:00:00Z",
      label: "Worker",
      tone: "info" as const,
      subagent: {
        id: "exact-child",
        label: "Worker",
        status: "active" as const,
        startedAt: "2026-01-01T00:00:00Z",
        lifecycleRevision: "sequence:1:8:same-row",
      },
    };
    const unknown = {
      ...entry,
      subagent: {
        ...entry.subagent,
        status: "unknown" as const,
        lifecycleRevision: `${entry.subagent.lifecycleRevision}:unverified`,
      },
    };
    expect(mergeHistoricalSubagentEntries([entry], [unknown])[0]?.subagent.status).toBe("unknown");
    expect(mergeHistoricalSubagentEntries([unknown], [entry])[0]?.subagent.status).toBe("active");
  });

  it("keeps the complete snapshot roster while merging only newer paged lifecycle fields", () => {
    const turnId = "turn-history" as never;
    const makeEntry = (input: {
      id: string;
      childId: string;
      updatedAt: string;
      status: "active" | "completed";
      lifecycleRevision?: string;
      startedAt?: string;
      completedAt?: string;
      description?: string;
      historyId?: string;
    }) => ({
      id: input.id,
      turnId,
      createdAt: "2026-01-01T00:00:00Z",
      label: input.childId,
      tone: "info" as const,
      subagent: {
        id: input.childId,
        label: input.childId,
        status: input.status,
        startedAt: input.startedAt ?? "2026-01-01T00:00:00Z",
        updatedAt: input.updatedAt,
        ...(input.lifecycleRevision ? { lifecycleRevision: input.lifecycleRevision } : {}),
        ...(input.completedAt ? { completedAt: input.completedAt } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.historyId ? { historyId: input.historyId } : {}),
      },
    });
    const snapshotA = makeEntry({
      id: "snapshot-a",
      childId: "child-a",
      updatedAt: "2026-01-01T00:00:10Z",
      status: "completed",
      completedAt: "2026-01-01T00:00:10Z",
      description: "Complete saved description",
      historyId: "history-a",
    });
    const snapshotB = makeEntry({
      id: "snapshot-b",
      childId: "child-b",
      updatedAt: "2026-01-01T00:00:08Z",
      status: "completed",
    });
    const partialOlderA = makeEntry({
      id: "page-a-old",
      childId: "child-a",
      updatedAt: "2026-01-01T00:00:05Z",
      status: "active",
    });
    const pageOnlyC = makeEntry({
      id: "page-c",
      childId: "child-c",
      updatedAt: "2026-01-01T00:00:12Z",
      status: "completed",
    });

    const merged = mergeHistoricalSubagentEntries(
      [snapshotA, snapshotB],
      [partialOlderA, pageOnlyC],
    );
    expect(merged.map((entry) => entry.subagent.id)).toEqual(["child-a", "child-b", "child-c"]);
    expect(merged[0]?.subagent).toMatchObject({
      status: "completed",
      description: "Complete saved description",
      historyId: "history-a",
    });

    const sameTimestampNewerSequence = makeEntry({
      id: "page-a-new",
      childId: "child-a",
      updatedAt: "2026-01-01T00:00:10Z",
      lifecycleRevision: "sequence:11:10:page-a-new",
      status: "active",
      description: "Newest lifecycle revision",
    });
    const sameTimestampSnapshot = makeEntry({
      id: "snapshot-a-live",
      childId: "child-a",
      updatedAt: "2026-01-01T00:00:10Z",
      lifecycleRevision: "sequence:10:15:snapshot-a-live",
      status: "active",
      description: "Older lifecycle revision",
      historyId: "history-a",
    });
    expect(
      mergeHistoricalSubagentEntries([sameTimestampSnapshot], [sameTimestampNewerSequence])[0]
        ?.subagent,
    ).toMatchObject({
      lifecycleRevision: "sequence:11:10:page-a-new",
      status: "active",
      description: "Newest lifecycle revision",
      historyId: "history-a",
    });

    const delayedProgress = makeEntry({
      id: "page-a-delayed-progress",
      childId: "child-a",
      updatedAt: "2026-01-01T00:00:12Z",
      lifecycleRevision: "sequence:12:23:page-a-delayed-progress",
      status: "active",
      startedAt: "2026-01-01T00:00:00Z",
      description: "Delayed progress must not resurrect",
    });
    expect(
      mergeHistoricalSubagentEntries([snapshotA], [delayedProgress])[0]?.subagent,
    ).toMatchObject({
      status: "completed",
      description: "Complete saved description",
    });
  });
});

describe("computeMessageDurationStart", () => {
  it("returns message createdAt when there is no preceding user message", () => {
    const result = computeMessageDurationStart([
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:05Z",
        completedAt: "2026-01-01T00:00:10Z",
      },
    ]);
    expect(result).toEqual(new Map([["a1", "2026-01-01T00:00:05Z"]]));
  });

  it("uses the user message createdAt for the first assistant response", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("uses the previous assistant completedAt for subsequent assistant responses", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        completedAt: "2026-01-01T00:00:55Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:30Z"],
      ]),
    );
  });

  it("does not advance the boundary for a streaming message without completedAt", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      { id: "a1", role: "assistant", createdAt: "2026-01-01T00:00:30Z" },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:00:55Z",
        completedAt: "2026-01-01T00:00:55Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["a2", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("resets the boundary on a new user message", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
      { id: "u2", role: "user", createdAt: "2026-01-01T00:01:00Z" },
      {
        id: "a2",
        role: "assistant",
        createdAt: "2026-01-01T00:01:20Z",
        completedAt: "2026-01-01T00:01:20Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
        ["u2", "2026-01-01T00:01:00Z"],
        ["a2", "2026-01-01T00:01:00Z"],
      ]),
    );
  });

  it("handles system messages without affecting the boundary", () => {
    const result = computeMessageDurationStart([
      { id: "u1", role: "user", createdAt: "2026-01-01T00:00:00Z" },
      { id: "s1", role: "system", createdAt: "2026-01-01T00:00:01Z" },
      {
        id: "a1",
        role: "assistant",
        createdAt: "2026-01-01T00:00:30Z",
        completedAt: "2026-01-01T00:00:30Z",
      },
    ]);

    expect(result).toEqual(
      new Map([
        ["u1", "2026-01-01T00:00:00Z"],
        ["s1", "2026-01-01T00:00:00Z"],
        ["a1", "2026-01-01T00:00:00Z"],
      ]),
    );
  });

  it("returns empty map for empty input", () => {
    expect(computeMessageDurationStart([])).toEqual(new Map());
  });
});

describe("normalizeCompactToolLabel", () => {
  it("removes trailing completion wording from command labels", () => {
    expect(normalizeCompactToolLabel("Ran command complete")).toBe("Ran command");
  });

  it("removes trailing completion wording from other labels", () => {
    expect(normalizeCompactToolLabel("Read file completed")).toBe("Read file");
  });
});

describe("deriveHistoricalWorkLogDisplayState", () => {
  it("shows raw DB counts as a lower bound until all activity has been loaded and rendered", () => {
    expect(
      deriveHistoricalWorkLogDisplayState({
        snapshotEntryCount: 2,
        previewEntryCount: 2,
        visibleEntryCount: 2,
        loadedRawActivityCount: 0,
        rawTotalCount: 9,
        loadedOffset: null,
      }),
    ).toEqual({
      countIsLowerBound: true,
      countLabel: " (2+)",
      displayCount: 2,
    });
  });

  it("uses the exact visible count after Show all loads every raw activity row", () => {
    expect(
      deriveHistoricalWorkLogDisplayState({
        snapshotEntryCount: 2,
        previewEntryCount: 2,
        visibleEntryCount: 2,
        loadedRawActivityCount: 9,
        rawTotalCount: 9,
        loadedOffset: 0,
      }),
    ).toEqual({
      countIsLowerBound: false,
      countLabel: " (2)",
      displayCount: 2,
    });
  });

  it("marks snapshot-only historical counts as lower bounds to avoid collapsed-row DB fetches", () => {
    expect(
      deriveHistoricalWorkLogDisplayState({
        snapshotEntryCount: 2,
        previewEntryCount: 2,
        visibleEntryCount: 2,
        loadedRawActivityCount: 0,
        rawTotalCount: null,
        loadedOffset: null,
      }),
    ).toEqual({
      countIsLowerBound: true,
      countLabel: " (2+)",
      displayCount: 2,
    });
  });
});

describe("historical work-log presence", () => {
  it("retains positive proof through removed/reordered exclusions but invalidates newly excluded work", () => {
    const previous = {
      excludeActivityIds: [EventId.make("retained-settings")],
      excludeOperations: [
        { kind: "tool" as const, id: "one" },
        { kind: "summary" as const, id: "two" },
      ],
      excludeTurnStartAck: true,
    };
    expect(preservesEarlierWorkLogPresence(previous, {})).toBe(true);
    expect(
      preservesEarlierWorkLogPresence(previous, {
        ...previous,
        excludeOperations: previous.excludeOperations.toReversed(),
      }),
    ).toBe(true);
    expect(
      preservesEarlierWorkLogPresence(previous, {
        excludeOperations: [previous.excludeOperations[0]!],
      }),
    ).toBe(true);
    expect(
      preservesEarlierWorkLogPresence(previous, {
        excludeOperations: [{ kind: "tool", id: "new" }],
      }),
    ).toBe(false);
    expect(
      preservesEarlierWorkLogPresence(previous, {
        excludeOperations: [{ kind: "summary", id: "one" }],
      }),
    ).toBe(false);
    expect(
      preservesEarlierWorkLogPresence(previous, {
        excludeActivityIds: [EventId.make("new-settings")],
      }),
    ).toBe(false);
    expect(preservesEarlierWorkLogPresence({}, { excludeTurnStartAck: true })).toBe(false);
  });
  const snapshotTurnId = "turn-snapshot" as never;
  const persistedTurnId = "turn-persisted" as never;
  const emptyTurnId = "turn-empty" as never;
  const unresolvedTurnId = "turn-unresolved" as never;
  const summaries = new Map([
    [
      snapshotTurnId,
      {
        turnId: snapshotTurnId,
        snapshotEntryCount: 1,
        previewEntries: [
          {
            id: "snapshot-work",
            turnId: snapshotTurnId,
            createdAt: "2026-01-01T00:00:00Z",
            label: "Ran command",
            tone: "tool" as const,
          },
        ],
      },
    ],
    [persistedTurnId, { turnId: persistedTurnId, snapshotEntryCount: 0, previewEntries: [] }],
    [emptyTurnId, { turnId: emptyTurnId, snapshotEntryCount: 0, previewEntries: [] }],
    [unresolvedTurnId, { turnId: unresolvedTurnId, snapshotEntryCount: 0, previewEntries: [] }],
  ]);

  it("keeps snapshot and DB-confirmed rows while omitting empty or unresolved placeholders", () => {
    const filtered = filterHistoricalWorkLogSummariesByPresence({
      summaries,
      presenceByTurnId: new Map([
        [persistedTurnId, true],
        [emptyTurnId, false],
      ]),
    });

    expect([...filtered.keys()]).toEqual([snapshotTurnId, persistedTurnId]);
  });

  it("probes only turns not already resolved from snapshots or prior presence results", () => {
    const candidates = findHistoricalWorkLogPresenceCandidates({
      summaries,
      presenceByTurnId: new Map([
        [persistedTurnId, true],
        [emptyTurnId, false],
      ]),
    });

    expect(candidates).toEqual([unresolvedTurnId]);
  });

  it("keeps an inconclusive attempt hidden without treating it as an unresolved request to repeat", () => {
    const presenceByTurnId = new Map<TurnId, boolean | undefined>([
      [persistedTurnId, true],
      [emptyTurnId, false],
      [unresolvedTurnId, undefined],
    ]);
    expect([
      ...filterHistoricalWorkLogSummariesByPresence({ summaries, presenceByTurnId }).keys(),
    ]).toEqual([snapshotTurnId, persistedTurnId]);
    expect(findHistoricalWorkLogPresenceCandidates({ summaries, presenceByTurnId })).toEqual([]);
  });
});

describe("resolveAssistantMessageCopyState", () => {
  it("returns enabled copy state for assistant messages with text", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "Ship it",
      }),
    ).toEqual({
      text: "Ship it",
      visible: true,
    });
  });

  it("hides copy for empty assistant messages", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: "   ",
      }),
    ).toEqual({
      text: null,
      visible: false,
    });
  });

  it("hides copy for assistant messages without copy affordance", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: false,
        text: "Interim thought",
      }),
    ).toEqual({
      text: "Interim thought",
      visible: false,
    });
  });
});

describe("deriveMessagesTimelineRows", () => {
  it("enables assistant copy for every assistant text message in a turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Write a poem",
            turnId: null,
            createdAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "I should ground this first.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            completedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Here is the poem.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            completedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      completionDividerAfterEntryId: "assistant-final-entry",
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows).toHaveLength(2);
    expect(assistantRows[0]?.showAssistantCopyButton).toBe(true);
    expect(assistantRows[1]?.showAssistantCopyButton).toBe(true);
    expect(rows.at(-1)).toMatchObject({
      kind: "completion-divider",
      completionSummary: null,
    });
  });

  it("attaches completionSummary only to the completion-divider row", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-one-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-one" as never,
            role: "assistant",
            text: "Earlier response.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            completedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-two-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-two" as never,
            role: "assistant",
            text: "Active response.",
            turnId: "turn-2" as never,
            createdAt: "2026-01-01T00:00:20Z",
            completedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      completionDividerAfterEntryId: "assistant-two-entry",
      completionSummary: "done",
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows[0]?.completionSummary).toBeNull();
    expect(assistantRows[1]?.completionSummary).toBeNull();
    expect(rows.at(-1)).toMatchObject({
      kind: "completion-divider",
      completionSummary: "done",
    });
  });

  it("projects user revert counts onto the affected rows", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Do the thing",
            turnId: null,
            createdAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "Done",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            completedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map([["user-1" as never, 1]]),
    });

    const userRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "user",
    );
    expect(userRow?.revertTurnCount).toBe(1);
  });

  it("keeps primary summary updates stable and excludes only their exact Claude history operation", () => {
    const turnId = "turn-summary" as TurnId;
    const summary: Extract<TimelineEntry, { kind: "provider-summary" }> = {
      id: 'provider-summary:["turn-summary","block-0"]',
      kind: "provider-summary",
      operationKey: '["turn-summary","block-0"]',
      turnId,
      createdAt: "2026-01-01T00:00:01Z",
      summary: {
        provider: "claudeAgent",
        text: "Received public text",
        status: "completed",
        truncated: false,
      },
    };
    const duplicate: WorkLogEntry = {
      id: "summary-activity",
      turnId,
      toolCallId: "block-0",
      createdAt: summary.createdAt,
      label: "Claude summary",
      tone: "info",
      publicSummary: summary.summary,
    };
    const input = {
      timelineEntries: [summary],
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
      historicalWorkLogSummariesByTurnId: new Map([
        [
          turnId,
          {
            turnId,
            snapshotEntryCount: 3,
            previewEntries: [
              duplicate,
              {
                ...duplicate,
                id: "opencode-same-id",
                publicSummary: { ...summary.summary, provider: "opencode" as const },
              },
              { ...duplicate, id: "unpromoted-legacy-block", toolCallId: "block-older" },
            ],
          },
        ],
      ]),
    };
    const rows = deriveMessagesTimelineRows(input);
    expect(rows.map((row) => row.kind)).toEqual(["historical-work", "provider-summary"]);
    expect(rows[0]).toMatchObject({
      summary: {
        snapshotEntryCount: 2,
        previewEntries: [{ id: "opencode-same-id" }, { id: "unpromoted-legacy-block" }],
      },
    });
    const initial = computeStableMessagesTimelineRows(rows, { byId: new Map(), result: [] });
    const repeated = computeStableMessagesTimelineRows(
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: [{ ...summary, summary: { ...summary.summary } }],
      }),
      initial,
    );
    expect(repeated.result).toBe(initial.result);
    const updated = computeStableMessagesTimelineRows(
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: [
          { ...summary, summary: { ...summary.summary, text: "Received corrected public text" } },
        ],
      }),
      repeated,
    );
    expect(updated.result[0]).toBe(initial.result[0]);
    expect(updated.result[1]).not.toBe(initial.result[1]);
    expect(updated.result[1]).toMatchObject({
      id: 'provider-summary:["turn-summary","block-0"]',
      createdAt: "2026-01-01T00:00:01Z",
      summary: { text: "Received corrected public text" },
    });
  });

  it("keeps a failed turn's log immediately after its exact input when a later message arrives", () => {
    const turnId = "failed-turn" as TurnId;
    const messages = [
      {
        id: "failed-input" as MessageId,
        role: "user" as const,
        text: "Same prompt",
        turnId: null,
        originatingTurn: { turnId, state: "error" as const },
        createdAt: "2026-01-01T00:00:00Z",
        streaming: false,
      },
      {
        id: "later-input" as MessageId,
        role: "user" as const,
        text: "Same prompt",
        turnId: null,
        createdAt: "2026-01-01T00:00:10Z",
        streaming: false,
      },
    ];
    const rows = deriveMessagesTimelineRows({
      timelineEntries: messages.map((message) => ({
        kind: "message" as const,
        id: message.id,
        createdAt: message.createdAt,
        message,
      })),
      historicalWorkLogSummariesByTurnId: new Map([
        [
          turnId,
          {
            turnId,
            snapshotEntryCount: 1,
            provider: ProviderDriverKind.make("gemini"),
            previewEntries: [
              {
                id: "failure",
                turnId,
                createdAt: "2026-01-01T00:00:11Z",
                label: "Provider error",
                tone: "error" as const,
              },
            ],
          },
        ],
      ]),
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    });
    expect(rows.map((row) => row.id)).toEqual([
      "failed-input",
      "historical-work:failed-turn",
      "response-failure:failed-turn",
      "later-input",
    ]);
    expect(rows[2]).toMatchObject({
      kind: "response-failure",
      turnId,
      userMessageId: "failed-input",
      provider: "gemini",
    });
    expect(messages[0]?.turnId).toBeNull();
  });

  it("attaches Claude refusals to the matching live or historical failure row", () => {
    const turnId = "refused" as TurnId;
    const createdAt = "2026-01-01T00:00:00Z";
    const user = {
      kind: "message" as const,
      id: "input",
      createdAt,
      message: {
        id: "input" as MessageId,
        role: "user" as const,
        text: "Fixture",
        createdAt,
        streaming: false,
        originatingTurn: { turnId, state: "error" as const },
      },
    };
    const entry = {
      id: "failure",
      turnId,
      createdAt,
      label: "Provider error",
      tone: "error" as const,
      providerDiagnostic: {
        recorded: true,
        category: "usage-policy" as const,
        claudeRefusalKey: "frontier_llm" as const,
        summary: {
          version: 1 as const,
          status: "error" as const,
          subject: { kind: "root" as const },
        },
      },
    };
    const work = { kind: "work" as const, id: entry.id, createdAt, entry };
    const base = {
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    };
    const live = deriveMessagesTimelineRows({ ...base, timelineEntries: [user, work] });
    expect(live.map((row) => row.kind)).toEqual(["message", "work", "response-failure"]);
    const blocked = { kind: "response-failure", turnId, claudeRefusalKey: "frontier_llm" };
    expect(live.at(-1)).toMatchObject(blocked);
    const historical = deriveMessagesTimelineRows({
      ...base,
      timelineEntries: [user],
      historicalWorkLogSummariesByTurnId: new Map([
        [turnId, { turnId, snapshotEntryCount: 1, previewEntries: [entry] }],
      ]),
    });
    expect(historical.map((row) => row.kind)).toEqual([
      "message",
      "historical-work",
      "response-failure",
    ]);
    expect(historical.at(-1)).toMatchObject(blocked);
    const unrelated = deriveMessagesTimelineRows({
      ...base,
      timelineEntries: [user, { ...work, entry: { ...entry, turnId: "other" as TurnId } }],
    });
    expect(unrelated.at(-1)).toMatchObject({ kind: "response-failure", turnId });
    expect(unrelated.at(-1)).not.toHaveProperty("claudeRefusalKey");
    // A terminal activity can arrive after the generic error. The virtualizer
    // must replace that row even though the failed turn and timestamp match.
    const initial = computeStableMessagesTimelineRows(unrelated, { byId: new Map(), result: [] });
    expect(computeStableMessagesTimelineRows(live, initial).result.at(-1)).toMatchObject(blocked);
    const unkeyed = {
      ...entry,
      providerDiagnostic: {
        recorded: true,
        category: entry.providerDiagnostic.category,
        summary: entry.providerDiagnostic.summary,
      },
    };
    const withoutKey = (provider: string) =>
      deriveMessagesTimelineRows({
        ...base,
        timelineEntries: [user],
        historicalWorkLogSummariesByTurnId: new Map([
          [
            turnId,
            {
              turnId,
              provider: ProviderDriverKind.make(provider),
              snapshotEntryCount: 1,
              previewEntries: [unkeyed],
            },
          ],
        ]),
      }).at(-1);
    expect(withoutKey("claudeAgent")).toMatchObject({ claudeRefusalKey: null });
    expect(withoutKey("codex")).not.toHaveProperty("claudeRefusalKey");
    expect(
      deriveMessagesTimelineRows({
        ...base,
        timelineEntries: [user, work],
        suppressResponseFailureTurnId: turnId,
      }).map((row) => row.kind),
    ).toEqual(["message", "work"]);
  });

  it("reports a failed response once after the turn's output, unless recovery owns it", () => {
    const turnId = "failed-turn" as TurnId;
    const userMessage = {
      id: "failed-input" as MessageId,
      role: "user" as const,
      text: "Prompt",
      turnId: null,
      originatingTurn: { turnId, state: "error" as const },
      createdAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const steer = {
      ...userMessage,
      id: "steer-into-failed-turn" as MessageId,
      originatingTurn: { turnId, state: "error" as const },
      createdAt: "2026-01-01T00:00:02Z",
    };
    const assistant = {
      id: "partial-answer" as MessageId,
      role: "assistant" as const,
      text: "Partial answer",
      turnId,
      createdAt: "2026-01-01T00:00:03Z",
      streaming: false,
    };
    const entries = [userMessage, steer, assistant].map((message) => ({
      kind: "message" as const,
      id: message.id,
      createdAt: message.createdAt,
      message,
    }));
    const base = {
      timelineEntries: entries,
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    };
    expect(deriveMessagesTimelineRows(base).map((row) => row.id)).toEqual([
      "failed-input",
      "steer-into-failed-turn",
      "partial-answer",
      "response-failure:failed-turn",
    ]);
    expect(
      deriveMessagesTimelineRows({ ...base, suppressResponseFailureTurnId: turnId }).map(
        (row) => row.kind,
      ),
    ).not.toContain("response-failure");
  });

  it("inserts collapsed historical work logs between a turn's user and assistant messages", () => {
    const turnId = "turn-1" as never;
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Do the thing",
            turnId: null,
            createdAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "Done",
            turnId,
            createdAt: "2026-01-01T00:00:20Z",
            completedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      historicalWorkLogSummariesByTurnId: new Map([
        [
          turnId,
          {
            turnId,
            snapshotEntryCount: 42,
            previewEntries: [
              {
                id: "work-1",
                turnId,
                createdAt: "2026-01-01T00:00:10Z",
                label: "Ran command",
                tone: "tool",
              },
            ],
          },
        ],
      ]),
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.kind)).toEqual(["message", "historical-work", "message"]);
    expect(rows[1]).toMatchObject({
      kind: "historical-work",
      turnId,
      summary: {
        snapshotEntryCount: 42,
      },
    });
  });
});

describe("manual compaction history", () => {
  it.each(["between messages", "after messages", "without messages"])(
    "retains a compaction turn %s without inventing a chat message",
    (position) => {
      const turnId = "manual-compaction" as never;
      const messages = [0, 20].map((second) => ({
        id: `message-${second}`,
        kind: "message" as const,
        createdAt: `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`,
        message: {
          id: `message-${second}` as never,
          role: "user" as const,
          text: "A normal message",
          turnId: `turn-${second}` as never,
          createdAt: `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`,
          streaming: false,
        },
      }));
      const rows = deriveMessagesTimelineRows({
        timelineEntries:
          position === "without messages"
            ? []
            : position === "after messages"
              ? messages.slice(0, 1)
              : messages,
        historicalWorkLogSummariesByTurnId: new Map([
          [
            turnId,
            {
              turnId,
              snapshotEntryCount: 1,
              previewEntries: [
                {
                  id: "compaction-result",
                  turnId,
                  createdAt: "2026-01-01T00:00:10Z",
                  label: "Context compacted",
                  itemType: "context_compaction",
                  tone: "tool",
                },
              ],
            },
          ],
        ]),
        completionDividerAfterEntryId: null,
        isWorking: false,
        activeTurnStartedAt: null,
        revertTurnCountByUserMessageId: new Map(),
      });
      expect(rows.map((row) => row.kind)).toEqual(
        position === "without messages"
          ? ["historical-work"]
          : position === "after messages"
            ? ["message", "historical-work"]
            : ["message", "historical-work", "message"],
      );
      expect(rows.filter((row) => row.kind === "historical-work")).toMatchObject([{ turnId }]);
    },
  );
});

describe("computeStableMessagesTimelineRows", () => {
  it("returns the previous result when row order and content are unchanged", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      turnId: null,
      createdAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    });

    const initial = computeStableMessagesTimelineRows(rows, {
      byId: new Map(),
      result: [],
    });

    const repeated = computeStableMessagesTimelineRows(rows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result).toBe(initial.result);
  });

  it("reuses work rows when equivalent timeline derivations create new grouped arrays", () => {
    const firstWorkEntry = {
      id: "work-1",
      createdAt: "2026-01-01T00:00:00Z",
      label: "thinking",
      detail: "Inspecting repository state",
      tone: "thinking" as const,
    };
    const secondWorkEntry = {
      id: "work-2",
      createdAt: "2026-01-01T00:00:01Z",
      label: "read",
      detail: "Reading package.json",
      tone: "tool" as const,
    };

    const createRows = () =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "entry-work-1",
            kind: "work",
            createdAt: firstWorkEntry.createdAt,
            entry: firstWorkEntry,
          },
          {
            id: "entry-work-2",
            kind: "work",
            createdAt: secondWorkEntry.createdAt,
            entry: secondWorkEntry,
          },
        ],
        completionDividerAfterEntryId: null,
        isWorking: false,
        activeTurnStartedAt: null,
        revertTurnCountByUserMessageId: new Map(),
      });

    const firstRows = createRows();
    const initial = computeStableMessagesTimelineRows(firstRows, {
      byId: new Map(),
      result: [],
    });
    const secondRows = createRows();

    expect(secondRows[0]).not.toBe(firstRows[0]);

    const repeated = computeStableMessagesTimelineRows(secondRows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result[0]).toBe(initial.result[0]);
  });

  it("returns a new result when row order changes without content changes", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      turnId: null,
      createdAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const firstRows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      completionDividerAfterEntryId: null,
      isWorking: false,
      activeTurnStartedAt: null,
      revertTurnCountByUserMessageId: new Map(),
    });

    const initial = computeStableMessagesTimelineRows(firstRows, {
      byId: new Map(),
      result: [],
    });

    const reordered = computeStableMessagesTimelineRows([firstRows[1]!, firstRows[0]!], initial);

    expect(reordered).not.toBe(initial);
    expect(reordered.result).toEqual([initial.result[1], initial.result[0]]);
  });
});
