import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  ClientOrchestrationCommand,
  ModelSelection,
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationLatestTurn,
  ProjectCreatedPayload,
  ProjectMetaUpdatedPayload,
  OrchestrationProposedPlan,
  OrchestrationSession,
  OrchestrationThreadTurnSubagentDetail,
  OrchestrationThreadTurnSubagentDetailInput,
  ProjectCreateCommand,
  ThreadMetaUpdatedPayload,
  ThreadDuplicatedPayload,
  ThreadForkedPayload,
  ThreadTurnStartCommand,
  ThreadCreatedPayload,
  ThreadTurnStartRequestedPayload,
  ProviderJournalMessageRepairResult,
  ProviderThreadAssistantMessagesRepairResult,
  ThreadTurnRuntimeRecovery,
} from "./orchestration.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const decodeProjectCreateCommand = Schema.decodeUnknownEffect(ProjectCreateCommand);
const decodeProjectCreatedPayload = Schema.decodeUnknownEffect(ProjectCreatedPayload);
const decodeProjectMetaUpdatedPayload = Schema.decodeUnknownEffect(ProjectMetaUpdatedPayload);
const decodeThreadTurnStartCommand = Schema.decodeUnknownEffect(ThreadTurnStartCommand);
const decodeThreadTurnStartRequestedPayload = Schema.decodeUnknownEffect(
  ThreadTurnStartRequestedPayload,
);
const decodeOrchestrationLatestTurn = Schema.decodeUnknownEffect(OrchestrationLatestTurn);
const decodeOrchestrationProposedPlan = Schema.decodeUnknownEffect(OrchestrationProposedPlan);
const decodeOrchestrationSession = Schema.decodeUnknownEffect(OrchestrationSession);
const encodeThreadCreatedPayload = Schema.encodeEffect(ThreadCreatedPayload);

function getOptionValue(
  options: ReadonlyArray<{ id: string; value: unknown }> | undefined,
  id: string,
): unknown {
  return options?.find((option) => option.id === id)?.value;
}
const decodeThreadCreatedPayload = Schema.decodeUnknownEffect(ThreadCreatedPayload);
const decodeThreadDuplicatedPayload = Schema.decodeUnknownEffect(ThreadDuplicatedPayload);
const decodeThreadForkedPayload = Schema.decodeUnknownEffect(ThreadForkedPayload);
const decodeOrchestrationCommand = Schema.decodeUnknownEffect(OrchestrationCommand);
const decodeClientOrchestrationCommand = Schema.decodeUnknownEffect(ClientOrchestrationCommand);
const decodeOrchestrationEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
const decodeThreadMetaUpdatedPayload = Schema.decodeUnknownEffect(ThreadMetaUpdatedPayload);
const decodeProviderJournalMessageRepairResult = Schema.decodeUnknownEffect(
  ProviderJournalMessageRepairResult,
);
const decodeProviderThreadAssistantMessagesRepairResult = Schema.decodeUnknownEffect(
  ProviderThreadAssistantMessagesRepairResult,
);
const decodeThreadTurnSubagentDetailInput = Schema.decodeUnknownEffect(
  OrchestrationThreadTurnSubagentDetailInput,
);
const decodeThreadTurnSubagentDetail = Schema.decodeUnknownEffect(
  OrchestrationThreadTurnSubagentDetail,
);

it.effect("keeps MCP question commands behind the internal orchestration boundary", () =>
  Effect.gen(function* () {
    const common = {
      commandId: "mcp-command",
      threadId: "mcp-thread",
      noticeMessageId: "mcp-notice",
      createdAt: "2026-11-05T00:00:00.000Z",
    };
    const commands = [
      {
        ...common,
        type: "thread.mcp-user-input.respond",
        requestId: "mcp-request",
        expectedRequestCreatedAt: common.createdAt,
        answers: { choice: "A" },
        action: "answered",
      },
      {
        ...common,
        type: "thread.async-question.answer",
        activityId: `codex-async-questions:${"a".repeat(64)}`,
        questionIndex: 0,
        answer: "A",
        messageId: "mcp-answer",
      },
      {
        ...common,
        type: "thread.mcp-async-questions.resolve",
        activityId: `codex-async-questions:${"a".repeat(64)}`,
        questionIndexes: [0],
        action: "skipped",
      },
    ];
    for (const command of commands) {
      assert.deepEqual(yield* decodeOrchestrationCommand(command), command);
      assert.equal((yield* Effect.exit(decodeClientOrchestrationCommand(command)))._tag, "Failure");
    }
  }),
);

it("qualifies optional Cafe continuation ordinals independently from delay bookkeeping", () => {
  const decode = Schema.decodeUnknownSync(ThreadTurnRuntimeRecovery);
  const recovery = {
    sourceEventSequence: 1,
    turnId: "root",
    sessionUpdatedAt: "2026-10-10T00:00:00.000Z",
    codexTransientFailure: {
      providerInstanceId: "codex",
      subagentRuntimeId: "123e4567-e89b-42d3-a456-426614174001",
      chainSourceEventSequence: 1,
      retryAttempt: 30,
    },
  };
  assert.deepEqual(decode(recovery), recovery);
  for (const continuationOrdinal of [1, 37, Number.MAX_SAFE_INTEGER]) {
    const input = {
      ...recovery,
      codexTransientFailure: {
        ...recovery.codexTransientFailure,
        continuationOrdinal,
        continuationOrdinalLowerBound: true,
      },
    };
    assert.deepEqual(decode(input), input);
  }
  for (const continuationOrdinal of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "37", null])
    assert.throws(() =>
      decode({
        ...recovery,
        codexTransientFailure: {
          ...recovery.codexTransientFailure,
          continuationOrdinal,
        },
      }),
    );
  assert.throws(() =>
    decode({
      ...recovery,
      codexTransientFailure: {
        ...recovery.codexTransientFailure,
        continuationOrdinal: 37,
        continuationOrdinalLowerBound: false,
      },
    }),
  );
});

it.effect("trims branded ids and command string fields at decode boundaries", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreateCommand({
      type: "project.create",
      commandId: " cmd-1 ",
      projectId: " project-1 ",
      title: " Project Title ",
      workspaceRoot: " /tmp/workspace ",
      additionalWorkspaceRoots: [" /tmp/docs ", " /tmp/tools "],
      defaultModelSelection: {
        provider: "codex",
        model: " gpt-5.2 ",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.commandId, "cmd-1");
    assert.strictEqual(parsed.projectId, "project-1");
    assert.strictEqual(parsed.title, "Project Title");
    assert.strictEqual(parsed.workspaceRoot, "/tmp/workspace");
    assert.deepStrictEqual(parsed.additionalWorkspaceRoots, ["/tmp/docs", "/tmp/tools"]);
    assert.strictEqual(parsed.createWorkspaceRootIfMissing, undefined);
    assert.deepStrictEqual(parsed.defaultModelSelection, {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.2",
    });
  }),
);

it.effect("decodes project.create with createWorkspaceRootIfMissing enabled", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreateCommand({
      type: "project.create",
      commandId: "cmd-1",
      projectId: "project-1",
      title: "Project Title",
      workspaceRoot: "/tmp/workspace",
      createWorkspaceRootIfMissing: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.createWorkspaceRootIfMissing, true);
  }),
);

it.effect("decodes canonical text on internal assistant completion commands", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationCommand({
      type: "thread.message.assistant.complete",
      commandId: "cmd-assistant-complete",
      threadId: "thread-1",
      messageId: "assistant-message-1",
      turnId: "turn-1",
      finalText: "Canonical completed assistant text.",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.type, "thread.message.assistant.complete");
    if (parsed.type === "thread.message.assistant.complete") {
      assert.strictEqual(parsed.finalText, "Canonical completed assistant text.");
    }
  }),
);

it.effect("decodes thread.duplicate client commands and duplicated payloads", () =>
  Effect.gen(function* () {
    const command = yield* decodeClientOrchestrationCommand({
      type: "thread.duplicate",
      commandId: "cmd-duplicate",
      sourceThreadId: "source-thread",
      targetThreadId: "target-thread",
      title: "Source Thread (copy)",
      createdAt: "2026-06-05T00:00:00.000Z",
    });
    assert.strictEqual(command.type, "thread.duplicate");
    if (command.type !== "thread.duplicate") {
      return;
    }
    assert.strictEqual(command.sourceThreadId, "source-thread");
    assert.strictEqual(command.targetThreadId, "target-thread");

    const payload = yield* decodeThreadDuplicatedPayload({
      sourceThreadId: "source-thread",
      targetThreadId: "target-thread",
      duplicatedAt: "2026-06-05T00:00:00.000Z",
    });
    assert.strictEqual(payload.sourceThreadId, "source-thread");
    assert.strictEqual(payload.targetThreadId, "target-thread");
  }),
);

it.effect("decodes provider-native thread fork commands and events", () =>
  Effect.gen(function* () {
    const command = yield* decodeClientOrchestrationCommand({
      type: "thread.fork",
      commandId: "cmd-fork",
      sourceThreadId: "source-thread",
      targetThreadId: "target-thread",
      title: "Source Thread (fork)",
      createdAt: "2026-08-21T00:00:00.000Z",
    });
    assert.strictEqual(command.type, "thread.fork");
    if (command.type !== "thread.fork") return;
    assert.strictEqual(command.sourceThreadId, "source-thread");
    assert.strictEqual(command.targetThreadId, "target-thread");

    const payload = yield* decodeThreadForkedPayload({
      sourceThreadId: "source-thread",
      targetThreadId: "target-thread",
      forkedAt: "2026-08-21T00:00:00.000Z",
    });
    assert.strictEqual(payload.sourceThreadId, "source-thread");
    assert.strictEqual(payload.targetThreadId, "target-thread");
  }),
);

it.effect("decodes historical project.created payloads with a default provider", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreatedPayload({
      projectId: "project-1",
      title: "Project Title",
      workspaceRoot: "/tmp/workspace",
      defaultModelSelection: {
        provider: "codex",
        model: "gpt-5.4",
      },
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.defaultModelSelection?.instanceId, "codex");
    assert.strictEqual(parsed.additionalWorkspaceRoots, undefined);
  }),
);

it.effect("decodes populated project additional workspace roots", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreatedPayload({
      projectId: "project-1",
      title: "Project Title",
      workspaceRoot: "/tmp/workspace",
      additionalWorkspaceRoots: ["/tmp/docs", " /tmp/tools "],
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.deepStrictEqual(parsed.additionalWorkspaceRoots, ["/tmp/docs", "/tmp/tools"]);
  }),
);

it.effect("decodes project.meta-updated payloads with explicit default provider", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectMetaUpdatedPayload({
      projectId: "project-1",
      additionalWorkspaceRoots: [" /tmp/docs "],
      defaultModelSelection: {
        provider: "claudeAgent",
        model: "claude-opus-4-6",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.defaultModelSelection?.instanceId, "claudeAgent");
    assert.deepStrictEqual(parsed.additionalWorkspaceRoots, ["/tmp/docs"]);
  }),
);

it.effect("rejects command fields that become empty after trim", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeProjectCreateCommand({
        type: "project.create",
        commandId: "cmd-1",
        projectId: "project-1",
        title: "  ",
        workspaceRoot: "/tmp/workspace",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("validates optional public history provenance without accepting native metadata", () =>
  Effect.gen(function* () {
    const detail = {
      provider: "codex",
      messages: [
        {
          key: "m0",
          role: "assistant",
          text: "Earlier final reply",
          timestamp: "2026-01-01T00:00:12.000Z",
          phase: "final_answer",
        },
      ],
      gaps: [],
      historyIncomplete: true,
      truncated: true,
    };
    assert.deepEqual(yield* decodeThreadTurnSubagentDetail(detail), detail);
    for (const invalid of [
      { ...detail, truncated: false },
      { ...detail, messages: [{ ...detail.messages[0], timestamp: "/private/path" }] },
      { ...detail, messages: [{ ...detail.messages[0], timestamp: "2026-02-30T00:00:12.000Z" }] },
      { ...detail, messages: [{ ...detail.messages[0], timestamp: "2026-01-01T00:00:12Z" }] },
      { ...detail, messages: [{ ...detail.messages[0], phase: "private" }] },
      { ...detail, messages: [{ ...detail.messages[0], role: "user" }] },
    ]) {
      assert.equal(
        (yield* decodeThreadTurnSubagentDetail(invalid).pipe(Effect.result))._tag,
        "Failure",
      );
    }
  }),
);

it.effect("bounds subagent detail identities and public transcript payloads", () =>
  Effect.gen(function* () {
    const input = yield* decodeThreadTurnSubagentDetailInput({
      threadId: " thread-1 ",
      turnId: " turn-1 ",
      subagentId: " child-1 ",
    });
    assert.deepStrictEqual(input, {
      threadId: "thread-1",
      turnId: "turn-1",
      subagentId: " child-1 ",
    });

    const detail = yield* decodeThreadTurnSubagentDetail({
      provider: "codex",
      messages: [
        { key: "m0", role: "user", text: "Audit the provider" },
        {
          key: "m1",
          role: "assistant",
          text: "## Result\n\nComplete.",
          omission: { tail: "Latest conclusion.", omittedUtf8Bytes: 128 },
        },
      ],
      gaps: [],
      truncated: true,
    });
    assert.strictEqual(detail.messages[1]?.text, "## Result\n\nComplete.");

    const oversizedId = yield* Effect.exit(
      decodeThreadTurnSubagentDetailInput({
        threadId: "thread-1",
        turnId: "turn-1",
        subagentId: "x".repeat(513),
      }),
    );
    assert.strictEqual(oversizedId._tag, "Failure");

    const oversizedMessage = yield* Effect.exit(
      decodeThreadTurnSubagentDetail({
        provider: "codex",
        messages: [{ key: "m0", role: "assistant", text: "x".repeat(32_769) }],
        gaps: [],
        truncated: true,
      }),
    );
    assert.strictEqual(oversizedMessage._tag, "Failure");

    const aggregateOverflow = yield* Effect.exit(
      decodeThreadTurnSubagentDetail({
        provider: "claude",
        messages: Array.from({ length: 5 }, (_, index) => ({
          key: `m${index}`,
          role: "assistant",
          text: "🙂".repeat(8_192),
        })),
        gaps: [],
        truncated: true,
      }),
    );
    assert.strictEqual(aggregateOverflow._tag, "Failure");

    const invalidGapAnchor = yield* Effect.exit(
      decodeThreadTurnSubagentDetail({
        provider: "codex",
        messages: [{ key: "m0", role: "assistant", text: "Latest" }],
        gaps: [
          { afterMessageKey: "provider-native-item-id", omittedMessages: 3, omittedUtf8Bytes: 42 },
        ],
        truncated: true,
      }),
    );
    assert.strictEqual(invalidGapAnchor._tag, "Failure");

    const falseTruncationClaim = yield* Effect.exit(
      decodeThreadTurnSubagentDetail({
        provider: "codex",
        messages: [
          {
            key: "m0",
            role: "assistant",
            text: "Retained head",
            omission: { tail: "retained tail", omittedUtf8Bytes: 10 },
          },
        ],
        gaps: [],
        truncated: false,
      }),
    );
    assert.strictEqual(falseTruncationClaim._tag, "Failure");

    const suffixGap = yield* Effect.exit(
      decodeThreadTurnSubagentDetail({
        provider: "codex",
        messages: [
          { key: "m0", role: "user", text: "Assignment" },
          { key: "m1", role: "assistant", text: "Stale progress" },
        ],
        gaps: [{ afterMessageKey: "m1", omittedMessages: 2, omittedUtf8Bytes: 20 }],
        truncated: true,
      }),
    );
    assert.strictEqual(suffixGap._tag, "Failure");

    const reverseOrderedGaps = yield* Effect.exit(
      decodeThreadTurnSubagentDetail({
        provider: "codex",
        messages: [
          { key: "m0", role: "user", text: "Assignment" },
          { key: "m1", role: "assistant", text: "Early progress" },
          { key: "m2", role: "assistant", text: "Latest progress" },
        ],
        gaps: [
          { afterMessageKey: "m1", omittedMessages: 2, omittedUtf8Bytes: 20 },
          { afterMessageKey: "m0", omittedMessages: 2, omittedUtf8Bytes: 20 },
        ],
        truncated: true,
      }),
    );
    assert.strictEqual(reverseOrderedGaps._tag, "Failure");
  }),
);

it.effect("preserves opaque subagent tuple whitespace and rejects bounded unsafe identities", () =>
  Effect.gen(function* () {
    const variants = [
      { subagentId: "child  exact", historyId: "history  exact" },
      { subagentId: " child  exact ", historyId: " history  exact " },
    ];
    const decoded = [];
    for (const variant of variants) {
      const expected = { threadId: "parent", turnId: "turn", ...variant };
      const value = yield* decodeThreadTurnSubagentDetailInput(expected);
      assert.deepStrictEqual(value, expected);
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(OrchestrationThreadTurnSubagentDetailInput)(value),
        expected,
      );
      decoded.push(value);
    }
    assert.notDeepStrictEqual(decoded[0], decoded[1]);
    const maximalIdentity = ` ${"x".repeat(510)} `;
    assert.strictEqual(
      (yield* decodeThreadTurnSubagentDetailInput({
        threadId: "parent",
        turnId: "turn",
        subagentId: maximalIdentity,
        historyId: maximalIdentity,
      })).historyId,
      maximalIdentity,
    );
    for (const invalid of [
      "",
      "x".repeat(513),
      "child\u0000",
      "child\n",
      "child\u007f",
      "child\u0085",
      "child\u061c",
      "child\u202e",
      "child\u2066",
    ]) {
      for (const field of ["subagentId", "historyId"] as const) {
        const result = yield* Effect.exit(
          decodeThreadTurnSubagentDetailInput({
            threadId: "parent",
            turnId: "turn",
            subagentId: "child",
            historyId: "history",
            [field]: invalid,
          }),
        );
        assert.strictEqual(result._tag, "Failure");
      }
    }
  }),
);

it.effect("decodes safe provider journal message repair results", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProviderJournalMessageRepairResult({
      status: "repaired",
      threadId: "thread-1",
      messageId: "assistant:item-1",
      reason: "suffix-appended",
      oldLength: 5,
      newLength: 12,
      appendedLength: 7,
      candidateCount: 1,
      provider: "codex",
      providerInstanceId: "codex",
      itemId: "item-1",
      sourceEventId: "evt-item-completed",
      source: "provider-journal",
    });

    assert.strictEqual(parsed.status, "repaired");
    assert.strictEqual(parsed.threadId, "thread-1");
    assert.strictEqual(parsed.messageId, "assistant:item-1");
    assert.strictEqual("suffix" in parsed, false);
    assert.strictEqual("completionText" in parsed, false);
  }),
);

it.effect("decodes safe thread assistant message repair aggregates", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProviderThreadAssistantMessagesRepairResult({
      threadId: "thread-1",
      sourcePolicy: "local-then-upstream",
      counts: {
        totalMessages: 2,
        eligibleMessages: 2,
        localAttempts: 2,
        upstreamAttempts: 1,
        repaired: 1,
        unchanged: 0,
        notEligible: 0,
        sourceNotFound: 0,
        ambiguousSource: 0,
        diverged: 0,
        upstreamUnavailable: 1,
        failed: 0,
      },
      results: [
        {
          status: "repaired",
          threadId: "thread-1",
          messageId: "assistant:item-1",
          oldLength: 5,
          newLength: 12,
          appendedLength: 7,
          provider: "codex",
          providerInstanceId: "codex",
          itemId: "item-1",
          source: "upstream-provider",
        },
        {
          status: "upstream-unavailable",
          threadId: "thread-1",
          messageId: "assistant:item-2",
          reason: "upstream-thread-read-failed",
          source: "upstream-provider",
        },
      ],
    });

    assert.strictEqual(parsed.counts.repaired, 1);
    assert.strictEqual(parsed.results[0]?.source, "upstream-provider");
    assert.strictEqual("suffix" in parsed.results[0]!, false);
    assert.strictEqual("completionText" in parsed.results[0]!, false);
  }),
);

it.effect("keeps provider journal repair out of client-dispatchable commands", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeClientOrchestrationCommand({
        type: "thread.message.assistant.repair-suffix",
        commandId: "cmd-repair",
        threadId: "thread-1",
        messageId: "assistant:item-1",
        turnId: "turn-1",
        suffix: "raw provider suffix",
        provider: "codex",
        sourceEventId: "evt-item-completed",
        oldLength: 5,
        newLength: 24,
        appendedLength: 19,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect("keeps the no-pending diagnostic admission fence server-only and opt-in", () =>
  Effect.gen(function* () {
    const command = {
      type: "thread.session.set",
      commandId: "server:unscoped-thread-error",
      threadId: "thread-1",
      session: {
        threadId: "thread-1",
        status: "error",
        providerName: "codex",
        providerInstanceId: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "Provider thread error",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    // Older internal callers remain valid. A caller cannot disable the fence
    // with false: only the explicit true literal opts into serialized refusal.
    assert.strictEqual((yield* decodeOrchestrationCommand(command)).type, "thread.session.set");
    const parsed = yield* decodeOrchestrationCommand({
      ...command,
      requiresNoPendingTurnStart: true,
    });
    if (parsed.type === "thread.session.set") {
      assert.strictEqual(parsed.requiresNoPendingTurnStart, true);
    } else {
      assert.fail("Expected a server session update.");
    }
    assert.strictEqual(
      (yield* Effect.exit(
        decodeOrchestrationCommand({ ...command, requiresNoPendingTurnStart: false }),
      ))._tag,
      "Failure",
    );
    // A client cannot mint this internal mutation with either command spelling.
    for (const commandId of [command.commandId, "client:unscoped-thread-error"]) {
      assert.strictEqual(
        (yield* Effect.exit(
          decodeClientOrchestrationCommand({
            ...command,
            commandId,
            requiresNoPendingTurnStart: true,
          }),
        ))._tag,
        "Failure",
      );
    }
  }),
);

it.effect("keeps startup-failure intent guards server-only and validates their sequence", () =>
  Effect.gen(function* () {
    const command = {
      type: "thread.session.set",
      commandId: "server:startup-failure",
      threadId: "thread-1",
      session: {
        threadId: "thread-1",
        status: "error",
        providerName: "codex",
        providerInstanceId: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "Provider did not start.",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      expectedTurnStartIntentSequence: 12,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const parsed = yield* decodeOrchestrationCommand(command);
    assert.strictEqual(parsed.type, "thread.session.set");
    if (parsed.type === "thread.session.set") {
      assert.strictEqual(parsed.expectedTurnStartIntentSequence, 12);
    }
    // Clients cannot mint session state even with a non-reserved command id.
    for (const commandId of [command.commandId, "client:startup-failure"]) {
      assert.strictEqual(
        (yield* Effect.exit(decodeClientOrchestrationCommand({ ...command, commandId })))._tag,
        "Failure",
      );
    }
    for (const sequence of [-1, 1.5, "12", Number.POSITIVE_INFINITY, Number.NaN]) {
      assert.strictEqual(
        (yield* Effect.exit(
          decodeOrchestrationCommand({ ...command, expectedTurnStartIntentSequence: sequence }),
        ))._tag,
        "Failure",
      );
    }
  }),
);

it.effect("keeps rewind completion guards server-only and validates their sequence", () =>
  Effect.gen(function* () {
    const command = {
      type: "thread.revert.complete",
      commandId: "server:rewind-complete",
      threadId: "thread-1",
      turnCount: 0,
      expectedControlSequence: 12,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const parsed = yield* decodeOrchestrationCommand(command);
    assert.strictEqual(parsed.type, "thread.revert.complete");
    if (parsed.type === "thread.revert.complete") {
      assert.strictEqual(parsed.expectedControlSequence, 12);
    }
    for (const commandId of [command.commandId, "client:rewind-complete"]) {
      assert.strictEqual(
        (yield* Effect.exit(decodeClientOrchestrationCommand({ ...command, commandId })))._tag,
        "Failure",
      );
    }
    for (const sequence of [-1, 1.5, "12", Number.POSITIVE_INFINITY, Number.NaN]) {
      assert.strictEqual(
        (yield* Effect.exit(
          decodeOrchestrationCommand({ ...command, expectedControlSequence: sequence }),
        ))._tag,
        "Failure",
      );
    }
    // Legacy Codex/Grok completion remains valid without a native-rewind CAS.
    assert.strictEqual(
      (yield* Effect.exit(
        decodeOrchestrationCommand({ ...command, expectedControlSequence: undefined }),
      ))._tag,
      "Success",
    );
  }),
);

it.effect("reserves server command ids at the external client decode boundary", () =>
  Effect.gen(function* () {
    const clientResult = yield* Effect.exit(
      decodeClientOrchestrationCommand({
        type: "thread.turn.steer",
        commandId: "server:forged-recovery-receipt",
        threadId: "thread-1",
        message: {
          messageId: "message-1",
          role: "user",
          text: "forged recovery",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    assert.strictEqual(clientResult._tag, "Failure");

    // Internal recovery commands deliberately retain this namespace. Their
    // deterministic identities make receipt replay idempotent after restart.
    const internal = yield* decodeOrchestrationCommand({
      type: "thread.activity.append",
      commandId: "server:trusted-recovery-receipt",
      threadId: "thread-1",
      activity: {
        id: "activity-1",
        tone: "info",
        kind: "provider.turn.steer.recovered",
        summary: "Provider steer recovered",
        payload: {
          provider: "codex",
          messageId: "message-1",
        },
        turnId: "turn-1",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(internal.commandId, "server:trusted-recovery-receipt");
  }),
);

it.effect("decodes thread.turn.start defaults for provider and runtime mode", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-1",
      threadId: "thread-1",
      message: {
        messageId: "msg-1",
        role: "user",
        text: "hello",
        attachments: [],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.modelSelection, undefined);
    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
    assert.strictEqual(parsed.interactionMode, DEFAULT_PROVIDER_INTERACTION_MODE);
  }),
);

it.effect("preserves explicit provider and runtime mode in thread.turn.start", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-2",
      threadId: "thread-1",
      message: {
        messageId: "msg-2",
        role: "user",
        text: "hello",
        attachments: [],
      },
      modelSelection: {
        provider: "codex",
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "auto",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.modelSelection?.instanceId, "codex");
    assert.strictEqual(parsed.runtimeMode, "full-access");
    assert.strictEqual(parsed.interactionMode, "auto");
  }),
);

it.effect("decodes thread.turn.steer for client upload and normalized command payloads", () =>
  Effect.gen(function* () {
    const clientParsed = yield* decodeClientOrchestrationCommand({
      type: "thread.turn.steer",
      commandId: "cmd-steer-1",
      threadId: "thread-1",
      message: {
        messageId: "msg-steer-1",
        role: "user",
        text: "adjust course",
        attachments: [
          {
            type: "image",
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 16,
            dataUrl: "data:image/png;base64,AAAA",
          },
        ],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(clientParsed.type, "thread.turn.steer");
    assert.strictEqual(clientParsed.message.attachments[0]?.type, "image");

    const normalizedParsed = yield* decodeOrchestrationCommand({
      type: "thread.turn.steer",
      commandId: "cmd-steer-2",
      threadId: "thread-1",
      message: {
        messageId: "msg-steer-2",
        role: "user",
        text: "adjust course",
        attachments: [
          {
            type: "image",
            id: "thread-1-att-1",
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 16,
          },
        ],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(normalizedParsed.type, "thread.turn.steer");
  }),
);

it.effect("accepts first-send bootstrap metadata and discards retired computer-use flags", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-bootstrap",
      threadId: "thread-1",
      message: {
        messageId: "msg-bootstrap",
        role: "user",
        text: "hello",
        attachments: [],
      },
      bootstrap: {
        createThread: {
          projectId: "project-1",
          title: "Bootstrap thread",
          computerUseEnabled: true,
          computerUseRevision: "7",
          modelSelection: {
            provider: "codex",
            model: "gpt-5.4",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        prepareWorktree: {
          projectCwd: "/tmp/workspace",
          baseBranch: "main",
          branch: "t3code/example",
        },
        runSetupScript: true,
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const thread = parsed.bootstrap?.createThread;
    assert.ok(thread);
    assert.strictEqual(thread.projectId, "project-1");
    assert.strictEqual(Object.hasOwn(thread, "computerUseEnabled"), false);
    assert.strictEqual(Object.hasOwn(thread, "computerUseRevision"), false);
    assert.strictEqual(parsed.bootstrap?.prepareWorktree?.baseBranch, "main");
    assert.strictEqual(parsed.bootstrap?.runSetupScript, true);
  }),
);

it.effect("decodes thread.created runtime mode for historical events", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadCreatedPayload({
      threadId: "thread-1",
      projectId: "project-1",
      title: "Thread title",
      modelSelection: {
        provider: "codex",
        model: "gpt-5.4",
      },
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
    assert.strictEqual(parsed.modelSelection.instanceId, "codex");
  }),
);

it.effect("decodes thread.meta-updated payloads with explicit provider", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadMetaUpdatedPayload({
      threadId: "thread-1",
      modelSelection: {
        provider: "claudeAgent",
        model: "claude-opus-4-6",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.modelSelection?.instanceId, "claudeAgent");
  }),
);

it.effect("decodes thread project moves through thread meta updates", () =>
  Effect.gen(function* () {
    const command = yield* decodeOrchestrationCommand({
      type: "thread.meta.update",
      commandId: "cmd-move-thread",
      threadId: "thread-1",
      projectId: "project-2",
    });
    assert.strictEqual(command.type, "thread.meta.update");
    assert.strictEqual(command.projectId, "project-2");

    const payload = yield* decodeThreadMetaUpdatedPayload({
      threadId: "thread-1",
      projectId: "project-2",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(payload.projectId, "project-2");
  }),
);

it.effect("decodes thread archive and unarchive commands", () =>
  Effect.gen(function* () {
    const archive = yield* decodeOrchestrationCommand({
      type: "thread.archive",
      commandId: "cmd-archive-1",
      threadId: "thread-1",
    });
    const unarchive = yield* decodeOrchestrationCommand({
      type: "thread.unarchive",
      commandId: "cmd-unarchive-1",
      threadId: "thread-1",
    });

    assert.strictEqual(archive.type, "thread.archive");
    assert.strictEqual(unarchive.type, "thread.unarchive");
  }),
);

it.effect("decodes thread archived and unarchived events", () =>
  Effect.gen(function* () {
    const archived = yield* decodeOrchestrationEvent({
      sequence: 1,
      eventId: "event-archive-1",
      aggregateKind: "thread",
      aggregateId: "thread-1",
      type: "thread.archived",
      occurredAt: "2026-01-01T00:00:00.000Z",
      commandId: "cmd-archive-1",
      causationEventId: null,
      correlationId: "cmd-archive-1",
      metadata: {},
      payload: {
        threadId: "thread-1",
        archivedAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const unarchived = yield* decodeOrchestrationEvent({
      sequence: 2,
      eventId: "event-unarchive-1",
      aggregateKind: "thread",
      aggregateId: "thread-1",
      type: "thread.unarchived",
      occurredAt: "2026-01-02T00:00:00.000Z",
      commandId: "cmd-unarchive-1",
      causationEventId: null,
      correlationId: "cmd-unarchive-1",
      metadata: {},
      payload: {
        threadId: "thread-1",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    });

    assert.strictEqual(archived.type, "thread.archived");
    assert.strictEqual(archived.payload.archivedAt, "2026-01-01T00:00:00.000Z");
    assert.strictEqual(unarchived.type, "thread.unarchived");
  }),
);

it.effect("decodes legacy steer intents as explicitly unbound recovery targets", () =>
  Effect.gen(function* () {
    const event = yield* decodeOrchestrationEvent({
      sequence: 3,
      eventId: "event-legacy-steer-intent",
      aggregateKind: "thread",
      aggregateId: "thread-1",
      type: "thread.turn-steer-requested",
      occurredAt: "2026-01-03T00:00:00.000Z",
      commandId: "cmd-legacy-steer-intent",
      causationEventId: null,
      correlationId: "cmd-legacy-steer-intent",
      metadata: {},
      payload: {
        threadId: "thread-1",
        messageId: "message-legacy-steer-intent",
        createdAt: "2026-01-03T00:00:00.000Z",
      },
    });

    assert.strictEqual(event.type, "thread.turn-steer-requested");
    if (event.type === "thread.turn-steer-requested") {
      assert.strictEqual(event.payload.expectedTurnId, null);
    }
  }),
);

it.effect("accepts provider-scoped model options in thread.turn.start", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-options",
      threadId: "thread-1",
      message: {
        messageId: "msg-options",
        role: "user",
        text: "hello",
        attachments: [],
      },
      modelSelection: {
        provider: "codex",
        model: "gpt-5.3-codex",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.modelSelection?.instanceId, "codex");
    assert.strictEqual(getOptionValue(parsed.modelSelection?.options, "reasoningEffort"), "high");
    assert.strictEqual(getOptionValue(parsed.modelSelection?.options, "fastMode"), true);
  }),
);

it.effect("normalizes legacy object-shaped modelSelection.options on decode", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadCreatedPayload({
      threadId: "thread-1",
      projectId: "project-1",
      title: "Legacy options thread",
      modelSelection: {
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        options: {
          effort: "max",
          fastMode: true,
          // Falsy/garbage entries are dropped, matching migration 026.
          emptyStr: "   ",
          nullish: null,
          nested: { foo: 1 },
        },
      },
      branch: null,
      worktreePath: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.strictEqual(parsed.modelSelection.instanceId, ProviderInstanceId.make("claudeAgent"));
    assert.deepStrictEqual(parsed.modelSelection.options, [
      { id: "effort", value: "max" },
      { id: "fastMode", value: true },
    ]);
  }),
);

it.effect("normalizes legacy object-shaped defaultModelSelection.options on decode", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeProjectCreatedPayload({
      projectId: "project-1",
      title: "Legacy default project",
      workspaceRoot: "/tmp/legacy",
      defaultModelSelection: {
        provider: "codex",
        model: "gpt-5.4",
        options: { reasoningEffort: "low" },
      },
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    assert.deepStrictEqual(parsed.defaultModelSelection?.options, [
      { id: "reasoningEffort", value: "low" },
    ]);
  }),
);

it.effect(
  "normalizes legacy object-shaped options on decode and re-encodes as canonical array",
  () =>
    Effect.gen(function* () {
      const decoded = yield* decodeThreadCreatedPayload({
        threadId: "thread-1",
        projectId: "project-1",
        title: "Round trip thread",
        modelSelection: {
          provider: "codex",
          model: "gpt-5.4",
          options: { fastMode: true },
        },
        branch: null,
        worktreePath: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });

      const encoded = yield* encodeThreadCreatedPayload(decoded);
      assert.deepStrictEqual(encoded.modelSelection.options, [{ id: "fastMode", value: true }]);
    }),
);

it.effect("accepts a title seed in thread.turn.start", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-title-seed",
      threadId: "thread-1",
      message: {
        messageId: "msg-title-seed",
        role: "user",
        text: "hello",
        attachments: [],
      },
      titleSeed: "Investigate reconnect failures",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.titleSeed, "Investigate reconnect failures");
  }),
);

it.effect("accepts a source proposed plan reference in thread.turn.start", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartCommand({
      type: "thread.turn.start",
      commandId: "cmd-turn-source-plan",
      threadId: "thread-2",
      message: {
        messageId: "msg-source-plan",
        role: "user",
        text: "implement this",
        attachments: [],
      },
      sourceProposedPlan: {
        threadId: "thread-1",
        planId: "plan-1",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.deepStrictEqual(parsed.sourceProposedPlan, {
      threadId: "thread-1",
      planId: "plan-1",
    });
  }),
);

it.effect(
  "decodes thread.turn-start-requested defaults for provider, runtime mode, and interaction mode",
  () =>
    Effect.gen(function* () {
      const parsed = yield* decodeThreadTurnStartRequestedPayload({
        threadId: "thread-1",
        messageId: "msg-1",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(parsed.modelSelection, undefined);
      assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
      assert.strictEqual(parsed.interactionMode, DEFAULT_PROVIDER_INTERACTION_MODE);
      assert.strictEqual(parsed.sourceProposedPlan, undefined);
    }),
);

it.effect("decodes thread.turn-start-requested source proposed plan metadata when present", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartRequestedPayload({
      threadId: "thread-2",
      messageId: "msg-2",
      sourceProposedPlan: {
        threadId: "thread-1",
        planId: "plan-1",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.deepStrictEqual(parsed.sourceProposedPlan, {
      threadId: "thread-1",
      planId: "plan-1",
    });
  }),
);

it.effect("decodes thread.turn-start-requested title seed when present", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeThreadTurnStartRequestedPayload({
      threadId: "thread-2",
      messageId: "msg-2",
      titleSeed: "Investigate reconnect failures",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.titleSeed, "Investigate reconnect failures");
  }),
);

it.effect("decodes latest turn source proposed plan metadata when present", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationLatestTurn({
      turnId: "turn-2",
      state: "running",
      requestedAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:01.000Z",
      completedAt: null,
      assistantMessageId: null,
      sourceProposedPlan: {
        threadId: "thread-1",
        planId: "plan-1",
      },
    });
    assert.deepStrictEqual(parsed.sourceProposedPlan, {
      threadId: "thread-1",
      planId: "plan-1",
    });
  }),
);

it.effect("decodes orchestration session runtime mode defaults", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationSession({
      threadId: "thread-1",
      status: "idle",
      providerName: null,
      providerSessionId: null,
      providerThreadId: null,
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.runtimeMode, DEFAULT_RUNTIME_MODE);
  }),
);

it.effect("defaults proposed plan implementation metadata for historical rows", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationProposedPlan({
      id: "plan-1",
      turnId: "turn-1",
      planMarkdown: "# Plan",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.strictEqual(parsed.implementedAt, null);
    assert.strictEqual(parsed.implementationThreadId, null);
  }),
);

it.effect("preserves proposed plan implementation metadata when present", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeOrchestrationProposedPlan({
      id: "plan-2",
      turnId: "turn-2",
      planMarkdown: "# Plan",
      implementedAt: "2026-01-02T00:00:00.000Z",
      implementationThreadId: "thread-2",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    assert.strictEqual(parsed.implementedAt, "2026-01-02T00:00:00.000Z");
    assert.strictEqual(parsed.implementationThreadId, "thread-2");
  }),
);

// ── ModelSelection: instance-keyed wire shape + legacy decoder ────────
//
// `ModelSelection` is routing-keyed on `instanceId` — never a driver kind.
// Persisted and in-flight payloads from pre-instance builds carry a
// `provider` field whose value was a driver kind; those payloads are migrated
// at the wire boundary by
// promoting `provider` to the default instance id for that driver
// (built-in drivers use the driver kind slug as their default instance id, so
// the migration is a 1:1 rename).
//
// These tests pin the rollback/fork tolerance invariant: legacy payloads
// decode cleanly for fork-provided drivers, and the decoded form uses
// `instanceId` uniformly regardless of origin.

const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelection);
const encodeModelSelection = Schema.encodeUnknownEffect(ModelSelection);

it.effect("ModelSelection migrates legacy `provider` field to `instanceId`", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      provider: "codex",
      model: "gpt-5-codex",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    assert.strictEqual(parsed.instanceId, ProviderInstanceId.make("codex"));
    assert.strictEqual(parsed.model, "gpt-5-codex");
    assert.deepStrictEqual(parsed.options, [{ id: "reasoningEffort", value: "high" }]);
  }),
);

it.effect("ModelSelection accepts an explicit instanceId routing key", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      instanceId: "codex_personal",
      model: "gpt-5-codex",
    });
    assert.strictEqual(parsed.instanceId, ProviderInstanceId.make("codex_personal"));
  }),
);

it.effect("ModelSelection prefers explicit instanceId over legacy provider", () =>
  Effect.gen(function* () {
    const parsed = yield* decodeModelSelection({
      provider: "codex",
      instanceId: "codex_personal",
      model: "gpt-5-codex",
    });
    assert.strictEqual(parsed.instanceId, ProviderInstanceId.make("codex_personal"));
  }),
);

it.effect(
  "ModelSelection decodes unknown driver kinds via legacy provider (rollback / fork invariant)",
  () =>
    Effect.gen(function* () {
      const parsed = yield* decodeModelSelection({
        provider: "ollama",
        model: "llama3:70b",
        options: [{ id: "temperature", value: "0.4" }],
      });
      assert.strictEqual(parsed.instanceId, ProviderInstanceId.make("ollama"));
      assert.strictEqual(parsed.model, "llama3:70b");
    }),
);

it.effect("ModelSelection encodes to the canonical instanceId wire form", () =>
  Effect.gen(function* () {
    const decoded = yield* decodeModelSelection({
      provider: "ollama",
      model: "llama3:70b",
      options: [{ id: "temperature", value: "0.4" }],
    });
    const encoded = yield* encodeModelSelection(decoded);
    assert.deepStrictEqual(encoded, {
      instanceId: "ollama",
      model: "llama3:70b",
      options: [{ id: "temperature", value: "0.4" }],
    });
  }),
);

it.effect("ModelSelection rejects malformed instance ids", () =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeModelSelection({
        instanceId: "1invalid", // must start with a letter
        model: "x",
      }),
    );
    assert.strictEqual(result._tag, "Failure");
  }),
);

it.effect(
  "keeps internal follow-up queue dispatch/block/guard fields behind the client boundary",
  () =>
    Effect.gen(function* () {
      const common = {
        commandId: "follow-up-cmd-1",
        threadId: "thread-1",
        itemId: "item-1",
      };
      const internalCommands = [
        {
          ...common,
          type: "thread.follow-up.dispatch",
          expectedRevision: 1,
          expectedControlSequence: 0,
          createdAt: "2026-12-07T00:00:00.000Z",
        },
        {
          ...common,
          type: "thread.follow-up.block",
          expectedRevision: 1,
          blockedCode: "secrets-unavailable",
          blockedReason: "Missing secret",
          updatedAt: "2026-12-07T00:00:00.000Z",
        },
        {
          type: "thread.turn.start",
          commandId: "server:follow-up:item-1",
          threadId: "thread-1",
          message: {
            messageId: "item-1",
            role: "user",
            text: "Queued prompt",
            attachments: [],
          },
          queuedFollowUp: { itemId: "item-1", revision: 1 },
          createdAt: "2026-12-07T00:00:00.000Z",
        },
      ];
      for (const command of internalCommands) {
        assert.deepEqual((yield* Effect.exit(decodeOrchestrationCommand(command)))._tag, "Success");
        assert.strictEqual(
          (yield* Effect.exit(decodeClientOrchestrationCommand(command)))._tag,
          "Failure",
        );
      }
      assert.strictEqual(
        (yield* Effect.exit(
          decodeClientOrchestrationCommand({
            type: "thread.follow-up.resume",
            commandId: "server:client-forged",
            threadId: "thread-1",
            resumedAt: "2026-12-07T00:00:00.000Z",
          }),
        ))._tag,
        "Failure",
      );
    }),
);

it.effect("decodes client and internal follow-up queue commands and events", () =>
  Effect.gen(function* () {
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    };
    const enqueueClient = yield* decodeClientOrchestrationCommand({
      type: "thread.follow-up.enqueue",
      commandId: "cmd-enqueue",
      threadId: "thread-1",
      itemId: "item-1",
      promptText: "Run tests next",
      attachments: [
        {
          type: "image",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
          dataUrl: "data:image/png;base64,AQIDBA==",
        },
      ],
      modelSelection,
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      resumeQueue: true,
      createdAt: "2026-12-07T00:00:00.000Z",
    });
    assert.strictEqual(enqueueClient.type, "thread.follow-up.enqueue");

    const updateClient = yield* decodeClientOrchestrationCommand({
      type: "thread.follow-up.update",
      commandId: "cmd-update",
      threadId: "thread-1",
      itemId: "item-1",
      expectedRevision: 1,
      promptText: "Updated prompt",
      attachments: [
        {
          type: "image",
          id: "thread_1-existing",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
        },
      ],
      modelSelection,
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      updatedAt: "2026-12-07T00:01:00.000Z",
    });
    assert.strictEqual(updateClient.type, "thread.follow-up.update");

    const sendNowClient = yield* decodeClientOrchestrationCommand({
      type: "thread.follow-up.send-now",
      commandId: "cmd-send-now",
      threadId: "thread-1",
      itemId: "item-1",
      expectedRevision: 2,
      mode: "interrupt-and-send",
      createdAt: "2026-12-07T00:02:00.000Z",
    });
    assert.strictEqual(sendNowClient.type, "thread.follow-up.send-now");

    const queuedItem = {
      id: "item-1",
      sortOrder: 0,
      revision: 1,
      promptText: "Run tests next",
      attachments: [],
      modelSelection,
      runtimeMode: DEFAULT_RUNTIME_MODE,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      queuedAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      blockedCode: null,
      blockedReason: null,
    };
    const baseEvent = {
      sequence: 10,
      eventId: "evt-10",
      aggregateKind: "thread",
      aggregateId: "thread-1",
      occurredAt: "2026-12-07T00:00:00.000Z",
      commandId: "cmd-1",
      causationEventId: null,
      correlationId: "cmd-1",
      metadata: {},
    };
    const events = [
      {
        ...baseEvent,
        type: "thread.follow-up-enqueued",
        payload: { threadId: "thread-1", item: queuedItem, resumeQueue: true },
      },
      {
        ...baseEvent,
        type: "thread.follow-up-updated",
        payload: { threadId: "thread-1", item: queuedItem, prioritize: true, resumeQueue: true },
      },
      {
        ...baseEvent,
        type: "thread.follow-up-removed",
        payload: {
          threadId: "thread-1",
          itemId: "item-1",
          removedAt: "2026-12-07T00:01:00.000Z",
        },
      },
      {
        ...baseEvent,
        type: "thread.follow-up-cleared",
        payload: { threadId: "thread-1", clearedAt: "2026-12-07T00:01:00.000Z" },
      },
      {
        ...baseEvent,
        type: "thread.follow-up-dispatched",
        payload: {
          threadId: "thread-1",
          itemId: "item-1",
          revision: 1,
          messageId: "item-1",
          dispatchedAt: "2026-12-07T00:01:00.000Z",
        },
      },
      {
        ...baseEvent,
        type: "thread.follow-up-blocked",
        payload: {
          threadId: "thread-1",
          itemId: "item-1",
          revision: 2,
          blockedCode: "stopped-before-send",
          blockedReason: "Stopped before send",
          updatedAt: "2026-12-07T00:01:00.000Z",
        },
      },
      {
        ...baseEvent,
        type: "thread.follow-up-resumed",
        payload: {
          threadId: "thread-1",
          itemId: "item-1",
          resumedAt: "2026-12-07T00:02:00.000Z",
        },
      },
    ];
    for (const event of events) {
      const decoded = yield* decodeOrchestrationEvent(event);
      assert.deepEqual(decoded, event);
    }
  }),
);
