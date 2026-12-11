import {
  ClientOrchestrationCommand,
  CommandId,
  MessageId,
  ProviderInstanceId,
  ProviderSendTurnInput,
  ThreadId,
  ThreadTurnStartCommand,
  ThreadTurnStartRequestedPayload,
  type OrchestrationReadModel,
  type OrchestrationThread,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { decideOrchestrationCommand } from "./decider.ts";

const now = "2026-10-05T00:00:00.000Z";
const threadId = ThreadId.make("native-review-chat");
const selection = {
  instanceId: ProviderInstanceId.make("codex-personal"),
  model: "gpt-6.1-sol",
  options: [],
};
function makeThread(): OrchestrationThread {
  return {
    id: threadId,
    projectId: null,
    title: "Review",
    modelSelection: selection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: null,
  };
}
const ordinaryCommand: typeof ThreadTurnStartCommand.Type = {
  type: "thread.turn.start",
  commandId: CommandId.make("review-command"),
  threadId,
  message: {
    messageId: MessageId.make("review-message"),
    role: "user",
    text: "Review the changes.",
    attachments: [],
  },
  modelSelection: selection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  createdAt: now,
};

async function decide(command: typeof ThreadTurnStartCommand.Type) {
  const readModel: OrchestrationReadModel = {
    snapshotSequence: 1,
    projects: [],
    threads: [makeThread()],
    updatedAt: now,
  };
  const result = await Effect.runPromise(decideOrchestrationCommand({ command, readModel }));
  return Array.isArray(result) ? result : [result];
}
describe("retired native Codex review", () => {
  const target = { type: "custom", instructions: "Inspect concurrency." } as const;

  it("rejects the retired field at command decoding and direct dispatch", async () => {
    const legacyCommand = { ...ordinaryCommand, codexReview: target };
    for (const schema of [ClientOrchestrationCommand, ThreadTurnStartCommand]) {
      const decode = Schema.decodeUnknownExit(schema);
      expect(decode(ordinaryCommand)._tag).toBe("Success");
      expect(decode(legacyCommand)._tag).toBe("Failure");
    }
    await expect(
      decide(legacyCommand as unknown as typeof ThreadTurnStartCommand.Type),
    ).rejects.toThrow("Native Codex review has been removed.");
  });

  it("rejects a legacy daemon request before it can become a provider prompt", () => {
    const decode = Schema.decodeUnknownExit(ProviderSendTurnInput);
    const request = { threadId, input: ordinaryCommand.message.text };
    expect(decode(request)._tag).toBe("Success");
    expect(decode({ ...request, codexReview: target })._tag).toBe("Failure");
    expect(decode({ ...request, codexReview: null })._tag).toBe("Failure");
  });

  it("retains the target when decoding a recorded review intent", () => {
    const decode = Schema.decodeUnknownSync(ThreadTurnStartRequestedPayload);
    expect(
      decode({
        threadId,
        messageId: ordinaryCommand.message.messageId,
        createdAt: now,
        codexReview: target,
      }),
    ).toHaveProperty("codexReview", target);
  });

  it("still accepts an ordinary message asking for a code review", async () => {
    const events = await decide(ordinaryCommand);
    expect(events.map((event) => event.type)).toEqual([
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);
    expect(events[0]?.payload).toMatchObject({ text: ordinaryCommand.message.text });
    expect(events[1]?.payload).not.toHaveProperty("codexReview");
  });
});
