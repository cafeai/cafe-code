import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  AstreaDraftContent,
  ClientOrchestrationCommand,
  ModelSelection,
  OrchestrationCommand,
  ProjectCreatedPayload,
  OrchestrationThreadTurnSubagentDetail,
  OrchestrationThreadTurnSubagentDetailInput,
  ThreadMetaUpdatedPayload,
  ThreadTurnStartCommand,
  ThreadCreatedPayload,
  ThreadTurnRuntimeRecovery,
} from "./orchestration.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const isClientCommand = Schema.is(ClientOrchestrationCommand);
const isOrchestrationCommand = Schema.is(OrchestrationCommand);
const isAstreaDraft = Schema.is(AstreaDraftContent);
const decodeProjectCreatedPayload = Schema.decodeUnknownEffect(ProjectCreatedPayload);
const decodeThreadTurnStartCommand = Schema.decodeUnknownEffect(ThreadTurnStartCommand);
const encodeThreadCreatedPayload = Schema.encodeEffect(ThreadCreatedPayload);
const decodeThreadCreatedPayload = Schema.decodeUnknownEffect(ThreadCreatedPayload);
const decodeOrchestrationCommand = Schema.decodeUnknownEffect(OrchestrationCommand);
const decodeClientOrchestrationCommand = Schema.decodeUnknownEffect(ClientOrchestrationCommand);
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

it("bounds starts, steers and both queue operations while keeping staged images out of history", () => {
  const base = {
    commandId: "cmd-attachments",
    threadId: "thread-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  const files = Array.from({ length: 33 }, (_, i) => ({
    type: "file",
    id: `file-${i}`,
    name: "part.txt",
    mimeType: "text/plain",
    sizeBytes: 1,
  }));
  const staged = {
    type: "image-upload",
    id: "upload-1",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 12,
  };
  for (const type of [
    "thread.turn.start",
    "thread.turn.steer",
    "thread.follow-up.enqueue",
    "thread.follow-up.update",
  ]) {
    const command = (attachments: unknown[]) =>
      type.startsWith("thread.turn.")
        ? { ...base, type, message: { messageId: "m", role: "user", text: "", attachments } }
        : {
            ...base,
            type,
            itemId: "item-1",
            promptText: "read",
            expectedRevision: 1,
            updatedAt: base.createdAt,
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            attachments,
          };
    for (const accepts of [isClientCommand, isOrchestrationCommand]) {
      assert.equal(accepts(command(files.slice(0, 32))), true, type);
      assert.equal(accepts(command(files)), false, type);
    }
    assert.equal(isClientCommand(command([staged])), true, type);
    assert.equal(isOrchestrationCommand(command([staged])), false, type);
  }
  assert.equal(isAstreaDraft({ prompt: "", attachments: [staged] }), false);
  assert.equal(isAstreaDraft({ prompt: "", attachments: files.slice(0, 8) }), true);
  assert.equal(isAstreaDraft({ prompt: "", attachments: files.slice(0, 9) }), false);
});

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
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const thread = parsed.bootstrap?.createThread;
    assert.ok(thread);
    assert.strictEqual(thread.projectId, "project-1");
    assert.strictEqual(Object.hasOwn(thread, "computerUseEnabled"), false);
    assert.strictEqual(Object.hasOwn(thread, "computerUseRevision"), false);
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

it("preserves standalone project association invariants and legacy full-access defaults", () => {
  const timestamp = "2026-10-03T04:00:00.000Z";
  const createFields = {
    title: "A conversation without a folder",
    modelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
    branch: null,
    worktreePath: null,
    createdAt: timestamp,
  };
  // Missing association must not become implicit standalone or inherited project.
  assert.throws(() =>
    Schema.decodeUnknownSync(ClientOrchestrationCommand)({
      type: "thread.create",
      commandId: "standalone-create",
      threadId: "standalone-thread",
      ...createFields,
      runtimeMode: "approval-required",
      interactionMode: "default",
    }),
  );

  // Legacy linked creation retains historical full-access permission default.
  const legacyDecoded = Schema.decodeUnknownSync(ThreadCreatedPayload)({
    ...createFields,
    threadId: "old-thread",
    projectId: "old-project",
    updatedAt: timestamp,
  });
  assert.strictEqual(legacyDecoded.projectId, "old-project");
  assert.strictEqual(legacyDecoded.runtimeMode, "full-access");

  // ThreadMetaUpdatedPayload distinguishes omitted vs null (detached) vs assigned projectId.
  const decodeUpdate = Schema.decodeUnknownSync(ThreadMetaUpdatedPayload);
  const baseUpdate = { threadId: "standalone-thread", title: "Renamed", updatedAt: timestamp };
  const unchanged = decodeUpdate(baseUpdate);
  const detached = decodeUpdate({ ...baseUpdate, projectId: null });
  const attached = decodeUpdate({ ...baseUpdate, projectId: "target-project" });
  assert.strictEqual(unchanged.projectId, undefined);
  assert.strictEqual(detached.projectId, null);
  assert.strictEqual(attached.projectId, "target-project");
  assert.strictEqual(
    Object.hasOwn(Schema.encodeSync(ThreadMetaUpdatedPayload)(unchanged), "projectId"),
    false,
  );
  assert.strictEqual(Schema.encodeSync(ThreadMetaUpdatedPayload)(detached).projectId, null);
});
