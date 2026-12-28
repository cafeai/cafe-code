import { describe, expect, it } from "vitest";
import * as Schema from "effect/Schema";

import { ClientOrchestrationCommand } from "./orchestration.ts";
import {
  ProviderRespondToUserInputInput,
  ProviderSendTurnInput,
  ProviderSteerTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderTurnStartResult,
  PROVIDER_SESSION_TITLE_MAX_CHARS,
} from "./provider.ts";
import { ProviderInteractionResponse } from "./providerInteraction.ts";
import { ProviderTurnConfiguration } from "./providerTurnConfiguration.ts";
import { ProviderUserInputUnanswered } from "./providerUserInput.ts";
import { SubagentLimits } from "./subagentLimits.ts";

const decodeProviderSessionStartInput = Schema.decodeUnknownSync(ProviderSessionStartInput);
const decodeProviderSendTurnInput = Schema.decodeUnknownSync(ProviderSendTurnInput);
const decodeProviderSession = Schema.decodeUnknownSync(ProviderSession);

describe.each([
  {
    name: "ProviderSteerTurnInput",
    decode: Schema.decodeUnknownSync(ProviderSteerTurnInput),
    input: { threadId: "thread-1", expectedTurnId: "turn-1", messageId: "message-1" },
  },
  {
    name: "ProviderSendTurnInput",
    decode: Schema.decodeUnknownSync(ProviderSendTurnInput),
    input: { threadId: "thread-1", messageId: "message-1" },
  },
])("$name", ({ decode, input }) => {
  it("accepts 32 images at the provider boundary and refuses a 33rd attachment", () => {
    const images = Array.from({ length: 32 }, (_, index) => ({
      type: "image",
      id: `image-${index}`,
      name: `plot-${index}.png`,
      mimeType: "image/png",
      sizeBytes: 100,
    }));
    expect(decode({ ...input, attachments: images }).attachments).toEqual(images);
    const file = {
      type: "file",
      id: "doc",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
    };
    expect(() => decode({ ...input, attachments: [...images, file] })).toThrow();
  });

  it("retains the exact safe delivery attempt and legacy omission", () => {
    expect(decode(input)).toEqual(input);
    for (const intentSequence of [0, Number.MAX_SAFE_INTEGER])
      expect(decode({ ...input, intentSequence }).intentSequence).toBe(intentSequence);
    for (const intentSequence of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null])
      expect(() => decode({ ...input, intentSequence })).toThrow();
  });
});

describe("ProviderTurnStartResult", () => {
  it("keeps legacy envelopes and admits only content-free known delivery kinds", () => {
    const decode = Schema.decodeUnknownSync(ProviderTurnStartResult);
    const legacy = { threadId: "thread-1", turnId: "turn-1" };
    expect(decode(legacy)).toEqual(legacy);
    expect(decode({ ...legacy, deliveryKind: "start" }).deliveryKind).toBe("start");
    expect(decode({ ...legacy, deliveryKind: "steer" }).deliveryKind).toBe("steer");
    expect(() => decode({ ...legacy, deliveryKind: "other" })).toThrow();
  });
});

describe("ProviderSessionStartInput", () => {
  it("accepts optional native title metadata and rejects oversized labels", () => {
    const input = {
      threadId: "thread-1",
      provider: "claudeAgent",
      runtimeMode: "full-access",
    };
    expect(decodeProviderSessionStartInput(input).title).toBeUndefined();
    expect(decodeProviderSessionStartInput({ ...input, title: "Cafe task" }).title).toBe(
      "Cafe task",
    );
    expect(() =>
      decodeProviderSessionStartInput({
        ...input,
        title: "x".repeat(PROVIDER_SESSION_TITLE_MAX_CHARS + 1),
      }),
    ).toThrow();
  });
});

describe("ProviderSendTurnInput", () => {
  it("binds failed-root continuation to all three private owner fields", () => {
    const proof = {
      turnId: "failed-root",
      providerThreadId: "native-thread",
      subagentRuntimeId: "79a58c30-cd43-4927-ae4a-d340ba31b613",
    };
    expect(
      decodeProviderSendTurnInput({ threadId: "thread-1", expectedFailedRoot: proof })
        .expectedFailedRoot,
    ).toEqual(proof);
    expect(
      decodeProviderSendTurnInput({ threadId: "thread-1" }).expectedFailedRoot,
    ).toBeUndefined();
    for (const malformed of [
      { ...proof, turnId: "" },
      { ...proof, providerThreadId: "" },
      { ...proof, subagentRuntimeId: "not-a-runtime" },
      { turnId: proof.turnId, providerThreadId: proof.providerThreadId },
    ])
      expect(() =>
        decodeProviderSendTurnInput({ threadId: "thread-1", expectedFailedRoot: malformed }),
      ).toThrow();
  });
});

describe("providerInstanceId routing key (slice-2 invariant)", () => {
  it("keeps failed-root availability separate from optional transient retry eligibility", () => {
    const session = {
      provider: "codex",
      providerInstanceId: "exact-account",
      status: "ready",
      runtimeMode: "full-access",
      threadId: "thread-1",
      createdAt: "2026-10-10T11:00:00Z",
      updatedAt: "2026-10-10T11:01:00Z",
    };
    const proof = {
      turnId: "failed-root",
      providerThreadId: "native-thread",
      observedAt: session.updatedAt,
    };
    expect(
      decodeProviderSession({ ...session, codexRootTurnFailure: proof }).codexRootTurnFailure,
    ).toEqual(proof);
    expect(
      decodeProviderSession({ ...session, codexRootTurnFailure: { ...proof, category: "server" } })
        .codexRootTurnFailure?.category,
    ).toBe("server");
    expect(decodeProviderSession(session).codexRootTurnFailure).toBeUndefined();
    for (const malformed of [
      { ...proof, category: "permanent" },
      { ...proof, providerThreadId: "" },
      { ...proof, observedAt: 1 },
    ])
      expect(() =>
        decodeProviderSession({ ...session, codexRootTurnFailure: malformed }),
      ).toThrow();
  });
  it("decodes optional native-root completion proof without requiring it from older daemons", () => {
    const session = {
      provider: "codex",
      providerInstanceId: "codex",
      status: "running",
      runtimeMode: "full-access",
      threadId: "thread-1",
      activeTurnId: "completed-root",
      createdAt: "2026-09-23T01:00:00Z",
      updatedAt: "2026-09-23T02:00:00Z",
    };
    const proof = {
      turnId: "completed-root",
      providerThreadId: "native-thread",
      observedAt: "2026-09-23T02:00:00Z",
    };
    expect(decodeProviderSession(session).codexRootTurnCompletion).toBeUndefined();
    expect(
      decodeProviderSession({ ...session, codexRootTurnCompletion: proof }).codexRootTurnCompletion,
    ).toEqual(proof);
    expect(() =>
      decodeProviderSession({
        ...session,
        codexRootTurnCompletion: { ...proof, observedAt: 123 },
      }),
    ).toThrow();
    expect(() =>
      decodeProviderSession({
        ...session,
        codexRootTurnCompletion: { ...proof, providerThreadId: "" },
      }),
    ).toThrow();
  });

  it("rejects providerInstanceId values that fail the slug pattern (defense in depth)", () => {
    expect(() =>
      decodeProviderSessionStartInput({
        threadId: "thread-1",
        provider: "codex",
        providerInstanceId: "1bad",
        runtimeMode: "full-access",
      }),
    ).toThrow();
  });
});

describe("consolidated provider boundary contracts", () => {
  it("requires every priority session binding field while accepting explicit legacy-null runtime", () => {
    const decode = Schema.decodeUnknownSync(ProviderSteerTurnInput);
    const binding = {
      providerInstanceId: "claude-personal",
      subagentRuntimeId: "b4613f5d-dd81-4c5d-a49f-8f51e331ef51",
      activeTurnId: "priority-turn",
    };
    const input = {
      threadId: "priority-chat",
      expectedTurnId: binding.activeTurnId,
      input: "Guidance",
    };
    expect(
      decode({ ...input, expectedPrioritySession: { ...binding, subagentRuntimeId: null } })
        .expectedPrioritySession?.subagentRuntimeId,
    ).toBeNull();
    for (const invalid of [
      { ...binding, providerInstanceId: "" },
      { ...binding, activeTurnId: "" },
      { providerInstanceId: binding.providerInstanceId, activeTurnId: binding.activeTurnId },
    ]) {
      expect(() => decode({ ...input, expectedPrioritySession: invalid })).toThrow();
    }
  });

  it("rejects oversized, control/bidi, unsupported envelopes and drops auth/prompt on ProviderTurnConfiguration", () => {
    const decode = Schema.decodeUnknownSync(ProviderTurnConfiguration);
    const snapshot = {
      version: 1,
      provider: "codex",
      providerInstanceId: "codex_work",
      providerDisplayName: "Codex Work",
      model: "gpt-6.1-sol",
      effort: "ultra",
      fastMode: false,
      runtimeMode: "full-access",
      interactionMode: "default",
      settingsSource: "submitted",
    };
    for (const invalid of [
      { ...snapshot, version: 2 },
      { ...snapshot, providerDisplayName: "a".repeat(201) },
      { ...snapshot, providerDisplayName: "Work\nAccount" },
      { ...snapshot, providerDisplayName: "Work\u2028Account" },
      { ...snapshot, providerDisplayName: "Work\u200e" },
      { ...snapshot, model: "gpt-6.1-sol\u202e" },
      { ...snapshot, effort: "x".repeat(81) },
      { ...snapshot, effort: "ultra\u0000" },
      { ...snapshot, settingsSource: "guessed" },
      { ...snapshot, fastMode: "false" },
      { ...snapshot, resolvedServiceTier: null },
      { ...snapshot, resolvedServiceTier: "priority\nforged" },
      { ...snapshot, resolvedServiceTier: "a".repeat(65) },
    ]) {
      expect(() => decode(invalid)).toThrow();
    }
    expect(decode({ ...snapshot, auth: { token: "private" }, prompt: "private" })).toEqual(
      snapshot,
    );
  });

  it("rejects invalid interaction keys without dropping just the offending answers", () => {
    const decode = Schema.decodeUnknownSync(ProviderInteractionResponse);
    const valid = { action: "accept", content: { ["f".repeat(128)]: true } };
    expect(decode(valid)).toEqual(valid);
    for (const key of ["", "f".repeat(129)]) {
      expect(() => decode({ ...valid, content: { ...valid.content, [key]: false } })).toThrow();
    }
  });

  it("refuses overlapping user-input answers/dispositions and unknown actions or overflows", () => {
    const response = {
      threadId: "thread-question",
      requestId: "request-question",
      answers: { "Actual?": "Yes" },
      unanswered: { "Actual?": "dismissed" },
    };
    expect(() => Schema.decodeUnknownSync(ProviderRespondToUserInputInput)(response)).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(ClientOrchestrationCommand)({
        type: "thread.user-input.respond",
        commandId: "question-command",
        ...response,
        createdAt: "2026-10-30T00:00:00.000Z",
      }),
    ).toThrow();
    for (const value of [
      { q: "replied_in_chat" },
      { q: "cancel" },
      { q: "" },
      Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`question-${i}`, "skipped"])),
      { ["x".repeat(16_385)]: "skipped" },
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [`${i}${"x".repeat(16_000)}`, "skipped"]),
      ),
    ]) {
      expect(() => Schema.decodeUnknownSync(ProviderUserInputUnanswered)(value)).toThrow();
    }
  });

  it("rejects misspelled subagent limit keys and distinguishes omitted metadata from explicit reset", () => {
    const decode = Schema.decodeUnknownSync(SubagentLimits);
    expect(() => decode({ claudeAgent: 4 })).toThrow();
    expect(() => decode({ codex: 4, environment: { PATH: "untrusted" } })).toThrow();
    const base = { type: "thread.meta.update", commandId: "limits-update", threadId: "chat" };
    const parse = Schema.decodeUnknownSync(ClientOrchestrationCommand);
    expect(parse(base)).not.toHaveProperty("subagentLimits");
    expect(parse({ ...base, subagentLimits: {} })).toHaveProperty("subagentLimits", {});
  });
});
