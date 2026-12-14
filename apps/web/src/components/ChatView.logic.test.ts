import { scopeThreadRef } from "@cafecode/client-runtime";
import {
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationThreadActivity,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type EnvironmentState, useStore } from "../store";
import { type Thread } from "../types";

it("retains bounded exact-account web consent in received queued-steer recovery and refuses malformed consent", () => {
  const activity: OrchestrationThreadActivity = {
    id: EventId.make("axiom-web-recovery"),
    tone: "error",
    kind: "provider.turn.steer.failed",
    summary: "Provider steer queued",
    turnId: TurnId.make("web-turn"),
    sequence: 4,
    createdAt: "2026-10-14T00:00:00.000Z",
    payload: {
      messageId: MessageId.make("web-message"),
      intentSequence: 3,
      retryableFollowUp: true,
      axiomWebConsent: { instanceId: "axiom-personal", enabled: true },
      axiomMcpSelection: { instanceId: "axiom-personal", revision: 7 },
      axiomCommandSelection: { instanceId: "axiom-personal", command: { name: "help" } },
    },
  };
  expect(readRetryableSteerFailure(activity)?.axiomWebConsent).toEqual({
    instanceId: "axiom-personal",
    enabled: true,
  });
  expect(readRetryableSteerFailure(activity)?.axiomMcpSelection).toEqual({
    instanceId: "axiom-personal",
    revision: 7,
  });
  expect(readRetryableSteerFailure(activity)?.axiomCommandSelection).toEqual({
    instanceId: "axiom-personal",
    command: { name: "help" },
  });
  for (const command of [{ name: "help\nlogout" }, { name: "/help" }, {}, { name: 1 }])
    expect(
      readRetryableSteerFailure({
        ...activity,
        payload: {
          ...(activity.payload as object),
          axiomCommandSelection: { instanceId: "axiom-personal", command },
        },
      })?.axiomCommandSelection,
    ).toBeUndefined();
  for (const revision of [-1, Number.MAX_SAFE_INTEGER + 1, "7", null])
    expect(
      readRetryableSteerFailure({
        ...activity,
        payload: {
          ...(activity.payload as object),
          axiomMcpSelection: { instanceId: "axiom-personal", revision },
        },
      })?.axiomMcpSelection,
    ).toBeUndefined();
  for (const consent of [
    { instanceId: "axiom-personal", enabled: "true" },
    { instanceId: "bad account", enabled: true },
    { enabled: true },
  ])
    expect(
      readRetryableSteerFailure({
        ...activity,
        payload: { ...(activity.payload as object), axiomWebConsent: consent },
      })?.axiomWebConsent,
    ).toBeUndefined();
});

import {
  buildLocalDraftThread,
  canRetryLegacyCodexRootCompletion,
  createLocalDispatchSnapshot,
  deriveRetryableSteerReplayCandidates,
  deriveSteeringDeliveryStatus,
  deriveComposerSendState,
  deriveLockedProvider,
  doesSteerFailureActivityMatchPending,
  doesSteerActivityMatchPendingAttempt,
  doesRetryableSteerFailureMatchPendingAttempt,
  doesSteerProcessingActivityMatchPending,
  doesClaudeSteerProcessingActivityMatchPending,
  hasServerAcknowledgedLocalDispatch,
  isSteerProcessingActivityTimely,
  mergePendingSteerSnapshotsForInterruptedTurn,
  readDeliveredSteerMessageId,
  readRetryableSteerFailure,
  readRecoveredSteerMessageId,
  readSteerProcessingMessageId,
  readSettledSteerReceipt,
  restoreCanonicalRetryImages,
  resolveFollowUpQueuePhase,
  resolveSendEnvMode,
  shouldResolvePendingSteerDispatch,
  shouldBackpressurePendingSteerDispatch,
  shouldPinTimelineToEndForLocalMessage,
  shouldWriteThreadErrorToCurrentServerThread,
  waitForStartedServerThread,
} from "./ChatView.logic";

const localEnvironmentId = EnvironmentId.make("environment-local");

describe("local draft error provenance", () => {
  it.each([null, "Select a base branch before sending."])(
    "keeps draft-only validation separate from provider errors: %s",
    (error) => {
      const threadId = ThreadId.make("local-validation-draft");
      const draft = {
        threadId,
        environmentId: localEnvironmentId,
        projectId: null,
        logicalProjectKey: null,
        createdAt: "2026-10-12T00:00:00.000Z",
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        envMode: "local" as const,
      };
      const before = structuredClone(draft);
      const thread = buildLocalDraftThread(
        threadId,
        draft,
        {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.1-sol",
        },
        error,
      );
      expect(thread.error).toBe(error);
      expect(thread.errorOrigin).toBe(error === null ? undefined : "local");
      expect(thread.session).toBeNull();
      expect(draft).toEqual(before);
    },
  );
});

describe("steering delivery presentation", () => {
  const accepted = {
    id: EventId.make("accepted"),
    kind: "provider.turn.steer.accepted",
    tone: "info",
    summary: "Steer accepted",
    turnId: TurnId.make("turn-1"),
    createdAt: "2026-10-09T12:00:01.000Z",
    payload: {
      provider: "codex",
      messageId: "message-1",
      acceptedTurnId: "turn-1",
      intentSequence: 42,
      clientCorrelationId: "correlation-1",
    },
  } satisfies OrchestrationThreadActivity;
  const waiting = {
    ...accepted,
    id: EventId.make("waiting"),
    kind: "runtime.warning",
    summary: "Runtime warning",
    createdAt: "2026-10-09T12:00:16.000Z",
    payload: {
      message:
        "Codex accepted turn/steer; it is queued until the active turn finishes current child-process work (4 live descendant processes).",
      detail: { clientCorrelationId: "correlation-1" },
    },
  } satisfies OrchestrationThreadActivity;
  const pending = {
    provider: "codex",
    pendingMessageId: "message-1",
    pendingIntentSequence: 42,
    dispatchedAt: "2026-10-09T12:00:00.000Z",
  };

  it("distinguishes dispatch from provider receipt and a correlated wait", () => {
    expect(deriveSteeringDeliveryStatus({ ...pending, activities: [] })).toBe("sending");
    expect(deriveSteeringDeliveryStatus({ ...pending, activities: [accepted] })).toBe("received");
    expect(deriveSteeringDeliveryStatus({ ...pending, activities: [accepted, waiting] })).toBe(
      "waiting",
    );
    expect(deriveSteeringDeliveryStatus({ ...pending, activities: [waiting] })).toBe("sending");
  });

  it("shows reversible exact-turn compaction without inventing acceptance", () => {
    for (const activities of [[], [accepted], [accepted, waiting]]) {
      expect(
        deriveSteeringDeliveryStatus({
          ...pending,
          activities,
          contextCompactionActive: true,
        }),
      ).toBe("waiting-for-compaction");
    }
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        activities: [],
        contextCompactionActive: false,
        previousStatus: "waiting-for-compaction",
      }),
    ).toBe("sending");
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        activities: [accepted],
        contextCompactionActive: false,
      }),
    ).toBe("received");
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        provider: "claudeAgent",
        activities: [],
        contextCompactionActive: true,
      }),
    ).toBe("steering");
  });

  it("ignores sibling and older-generation acceptance", () => {
    for (const payload of [
      { ...accepted.payload, messageId: "sibling-message" },
      { ...accepted.payload, intentSequence: 41 },
      { ...accepted.payload, provider: "claudeAgent" },
      { ...accepted.payload, acceptedTurnId: null },
    ]) {
      expect(
        deriveSteeringDeliveryStatus({ ...pending, activities: [{ ...accepted, payload }] }),
      ).toBe("sending");
    }
  });

  it("never adopts a reused-message receipt before its current command ACK", () => {
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        pendingIntentSequence: null,
        requiresIntentSequence: true,
        activities: [accepted],
      }),
    ).toBe("sending");
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        requiresIntentSequence: true,
        activities: [accepted],
      }),
    ).toBe("received");
  });

  it("does not use a sibling, earlier-attempt or unrelated warning", () => {
    const warnings = [
      { ...waiting, payload: { ...waiting.payload, detail: { clientCorrelationId: "sibling" } } },
      { ...waiting, turnId: TurnId.make("sibling-turn") },
      { ...waiting, createdAt: "2026-10-09T11:59:59.000Z" },
      { ...waiting, payload: { ...waiting.payload, message: "Provider transport retrying" } },
      { ...waiting, kind: "runtime.error" },
    ];
    for (const warning of warnings) {
      expect(deriveSteeringDeliveryStatus({ ...pending, activities: [accepted, warning] })).toBe(
        "received",
      );
    }
  });

  it("uses the exact intent sequence across client clock skew, and time before ACK", () => {
    const futureDispatch = { ...pending, dispatchedAt: "2026-10-09T12:01:00.000Z" };
    expect(
      deriveSteeringDeliveryStatus({ ...futureDispatch, activities: [accepted, waiting] }),
    ).toBe("waiting");
    expect(
      deriveSteeringDeliveryStatus({
        ...futureDispatch,
        pendingIntentSequence: null,
        activities: [accepted, waiting],
      }),
    ).toBe("sending");
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        pendingIntentSequence: null,
        activities: [accepted],
      }),
    ).toBe("received");
  });

  it("preserves generic steering for other providers and legacy receipt without a token", () => {
    expect(
      deriveSteeringDeliveryStatus({ ...pending, provider: "claudeAgent", activities: [] }),
    ).toBe("steering");
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        activities: [
          { ...accepted, payload: { ...accepted.payload, clientCorrelationId: undefined } },
          waiting,
        ],
      }),
    ).toBe("received");
  });

  it("retains an observed phase when bounded snapshots trim diagnostic activities", () => {
    for (const previousStatus of ["received", "waiting"] as const) {
      expect(deriveSteeringDeliveryStatus({ ...pending, activities: [], previousStatus })).toBe(
        previousStatus,
      );
    }
    expect(
      deriveSteeringDeliveryStatus({
        ...pending,
        activities: [accepted],
        previousStatus: "waiting",
      }),
    ).toBe("waiting");
  });
});

describe("pending steer attempt observation fence", () => {
  const activity = { payload: { messageId: "reused-id" }, sequence: 78 };
  const current = { pendingIntentSequence: 77, requiresIntentSequence: true };

  it("does not transfer reused pending ownership to an older blocked-root retry candidate", () => {
    for (const failureIntentSequence of [null, 41, 77]) {
      expect(
        doesRetryableSteerFailureMatchPendingAttempt({
          ...current,
          pendingIntentSequence: null,
          failureIntentSequence,
        }),
      ).toBe(false);
    }
    for (const failureIntentSequence of [null, 41]) {
      expect(
        doesRetryableSteerFailureMatchPendingAttempt({
          ...current,
          failureIntentSequence,
        }),
      ).toBe(false);
    }
    expect(
      doesRetryableSteerFailureMatchPendingAttempt({
        ...current,
        failureIntentSequence: 77,
      }),
    ).toBe(true);
    expect(
      doesRetryableSteerFailureMatchPendingAttempt({
        pendingIntentSequence: null,
        requiresIntentSequence: false,
        failureIntentSequence: null,
      }),
    ).toBe(true);
  });

  it("retains reused-ID rows before ACK and admits only current known intent or later canonical order", () => {
    expect(doesSteerActivityMatchPendingAttempt({ ...current, activity })).toBe(true);
    expect(
      doesSteerActivityMatchPendingAttempt({
        ...current,
        pendingIntentSequence: null,
        activity,
      }),
    ).toBe(false);
    expect(
      doesSteerActivityMatchPendingAttempt({
        ...current,
        activity: { ...activity, sequence: 77 },
      }),
    ).toBe(false);
    expect(
      doesSteerActivityMatchPendingAttempt({
        ...current,
        activity: { ...activity, sequence: 76 },
      }),
    ).toBe(false);
    expect(
      doesSteerActivityMatchPendingAttempt({
        ...current,
        activity: { payload: { intentSequence: 77 } },
      }),
    ).toBe(true);
    expect(
      doesSteerActivityMatchPendingAttempt({
        ...current,
        activity: { payload: { intentSequence: 41 }, sequence: 80 },
      }),
    ).toBe(false);
    expect(
      doesSteerActivityMatchPendingAttempt({
        ...current,
        activity: { payload: {} },
      }),
    ).toBe(false);
  });

  it("rejects malformed sequences without laundering them through another witness", () => {
    for (const sequence of [NaN, Infinity, -1, 77.5, "78", null]) {
      expect(
        doesSteerActivityMatchPendingAttempt({
          ...current,
          activity: { payload: { intentSequence: sequence }, sequence: 80 },
        }),
      ).toBe(false);
      expect(
        doesSteerActivityMatchPendingAttempt({
          ...current,
          activity: { payload: { intentSequence: 77 }, sequence } as unknown as typeof activity,
        }),
      ).toBe(false);
    }
  });

  it("keeps unversioned brand-new message compatibility without trusting stale known sequences", () => {
    expect(
      doesSteerActivityMatchPendingAttempt({
        pendingIntentSequence: null,
        activity: { payload: {} },
      }),
    ).toBe(true);
    expect(
      doesSteerActivityMatchPendingAttempt({
        pendingIntentSequence: 77,
        activity: { payload: {} },
      }),
    ).toBe(true);
    expect(
      doesSteerActivityMatchPendingAttempt({
        pendingIntentSequence: 77,
        activity: { payload: {}, sequence: 76 },
      }),
    ).toBe(false);
  });
});

const fetchBoundedRetryImage: typeof fetch = async () =>
  new Response(new Uint8Array([137, 80, 78, 71]), {
    status: 200,
    headers: { "content-type": "image/png" },
  });

async function fetchUnavailableRetryImage(url: RequestInfo | URL): Promise<Response> {
  const value = String(url);
  if (value.includes("oversized")) {
    return {
      ok: true,
      blob: async () => ({ size: Number.MAX_SAFE_INTEGER }) as Blob,
    } as Response;
  }
  throw new TypeError("preview transport unavailable");
}

describe("deriveComposerSendState", () => {
  it("ignores stale inline context placeholders when deciding sendability", () => {
    const state = deriveComposerSendState({
      prompt: "\uFFFC",
      imageCount: 0,
    });

    expect(state.trimmedPrompt).toBe("");
    expect(state.hasSendableContent).toBe(false);
  });

  it("keeps text and images sendable", () => {
    const state = deriveComposerSendState({
      prompt: `yoo \uFFFC waddup`,
      imageCount: 1,
    });

    expect(state.trimmedPrompt).toBe("yoo  waddup");
    expect(state.hasSendableContent).toBe(true);
  });
});

describe("deriveLockedProvider", () => {
  it("keeps started threads unlocked so they can switch provider instances", () => {
    const thread = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "completed",
        requestedAt: "2026-03-29T00:01:00.000Z",
        startedAt: "2026-03-29T00:01:01.000Z",
        completedAt: "2026-03-29T00:01:30.000Z",
      },
    });

    expect(
      deriveLockedProvider({
        thread: {
          ...thread,
          session: {
            status: "ready",
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            createdAt: "2026-03-29T00:02:00.000Z",
            updatedAt: "2026-03-29T00:02:00.000Z",
            orchestrationStatus: "ready",
          },
        },
        selectedProvider: "codex",
        threadProvider: "claudeAgent",
      }),
    ).toBeNull();
  });
});

describe("mergePendingSteerSnapshotsForInterruptedTurn", () => {
  it("matches Codex TUI by merging pending steer text into one next turn", () => {
    const merged = mergePendingSteerSnapshotsForInterruptedTurn([
      { promptText: "first pending steer", images: [] },
      { promptText: "second pending steer", images: [] },
    ]);

    expect(merged?.promptText).toBe("first pending steer\nsecond pending steer");
    expect(merged?.images).toEqual([]);
  });

  it("preserves image-only steers without adding empty newline padding", () => {
    const file = new File(["image"], "image.png", { type: "image/png" });
    const image = {
      type: "image" as const,
      id: "image-1",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: file.size,
      file,
      previewUrl: "memory:image-1",
    };

    const merged = mergePendingSteerSnapshotsForInterruptedTurn([
      { promptText: "", images: [image] },
      { promptText: "describe this", images: [] },
    ]);

    expect(merged?.promptText).toBe("describe this");
    expect(merged?.images).toEqual([image]);
  });
});

describe("shouldResolvePendingSteerDispatch", () => {
  it.each(["codex", "claudeAgent"])("keeps %s pending without explicit consumption", (provider) => {
    for (const observation of [
      { terminalTurnAfterSteer: true, assistantResponseAfterSteer: false },
      { terminalTurnAfterSteer: false, assistantResponseAfterSteer: true },
      { terminalTurnAfterSteer: true, assistantResponseAfterSteer: true },
    ]) {
      expect(
        shouldResolvePendingSteerDispatch({
          provider,
          ...observation,
          steerProcessingStarted: false,
          steerFailureRecorded: false,
          steerRecoveryRecorded: false,
        }),
      ).toBe(false);
    }
  });

  it.each(["codex", "claudeAgent"])(
    "resolves %s once its exact processing is observed",
    (provider) => {
      expect(
        shouldResolvePendingSteerDispatch({
          provider,
          terminalTurnAfterSteer: true,
          steerProcessingStarted: true,
          steerFailureRecorded: false,
          steerRecoveryRecorded: false,
          assistantResponseAfterSteer: false,
        }),
      ).toBe(true);
    },
  );

  it("resolves once the backend records Codex's no-active-turn recovery", () => {
    expect(
      shouldResolvePendingSteerDispatch({
        provider: "codex",
        terminalTurnAfterSteer: true,
        steerProcessingStarted: false,
        steerFailureRecorded: false,
        steerRecoveryRecorded: true,
        assistantResponseAfterSteer: false,
      }),
    ).toBe(true);
  });

  it.each(["claude", "axiom"])(
    "preserves the existing terminal-resolution rule for %s",
    (provider) => {
      expect(
        shouldResolvePendingSteerDispatch({
          provider,
          terminalTurnAfterSteer: true,
          steerProcessingStarted: false,
          steerFailureRecorded: false,
          steerRecoveryRecorded: false,
          assistantResponseAfterSteer: false,
        }),
      ).toBe(true);
    },
  );
});

describe("recent steer receipts", () => {
  const pending = {
    environmentId: EnvironmentId.make("receipt-env"),
    threadId: ThreadId.make("receipt-chat"),
    messageId: MessageId.make("receipt-input"),
    snapshot: { provider: "codex" },
    providerInstanceId: ProviderInstanceId.make("codex"),
    subagentRuntimeId: "runtime",
    turnId: TurnId.make("target-turn"),
    turnStartedAt: "2026-10-14T00:00:00.000Z",
    requiresIntentSequence: false,
    intentSequence: 42,
  };
  const thread = {
    environmentId: pending.environmentId,
    id: pending.threadId,
    session: {
      subagentRuntimeId: pending.subagentRuntimeId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: pending.providerInstanceId,
      status: "running" as const,
      orchestrationStatus: "running" as const,
      createdAt: pending.turnStartedAt,
      updatedAt: pending.turnStartedAt,
    },
    latestTurn: null,
    activities: [],
  };
  const activity = {
    id: EventId.make("observed"),
    createdAt: "2026-10-14T00:01:00.000Z",
    tone: "info",
    summary: "progress",
    sequence: 44,
    kind: "task.progress",
    turnId: pending.turnId,
    payload: {
      taskId: "codex-turn-steer-processing:token",
      usage: { messageId: pending.messageId, clientCorrelationId: "token" },
    },
  } satisfies OrchestrationThreadActivity;
  const acceptance = {
    ...activity,
    id: EventId.make("accepted"),
    kind: "provider.turn.steer.accepted",
    sequence: 43,
    payload: {
      provider: "codex",
      messageId: pending.messageId,
      clientCorrelationId: "token",
      acceptedTurnId: pending.turnId,
      intentSequence: pending.intentSequence,
    },
  };

  it("distinguishes exact pickup from acceptance, sibling, foreign and legacy markers", () => {
    expect(readSettledSteerReceipt({ ...thread, activities: [activity] }, pending)).toMatchObject({
      phase: "picked-up",
      turnStartedAt: pending.turnStartedAt,
      nextTurn: false,
    });
    for (const rejected of [
      acceptance,
      { ...activity, kind: "provider.turn.interrupt.completed" },
      { ...activity, payload: { taskId: activity.payload.taskId } },
      { ...activity, payload: { ...activity.payload, messageId: "sibling" } },
      {
        ...activity,
        payload: { ...activity.payload, taskId: "codex-turn-steer-processing:wrong-token" },
      },
      {
        ...activity,
        payload: {
          ...activity.payload,
          messageId: pending.messageId,
          usage: { ...activity.payload.usage, messageId: "sibling" },
        },
      },
      {
        ...activity,
        payload: {
          messageId: pending.messageId,
          description: "Codex app-server began processing turn/steer.",
        },
      },
      { ...activity, turnId: TurnId.make("another-turn") },
    ]) {
      expect(readSettledSteerReceipt({ ...thread, activities: [rejected] }, pending)).toBeNull();
    }
    expect(
      readSettledSteerReceipt(
        { ...thread, id: ThreadId.make("another-chat"), activities: [activity] },
        pending,
      ),
    ).toBeNull();
  });

  it("binds a reused ID to the accepted attempt and labels recovery as a new submission", () => {
    const retry = { ...pending, requiresIntentSequence: true };
    const read = (...activities: OrchestrationThreadActivity[]) =>
      readSettledSteerReceipt({ ...thread, activities }, retry);
    expect(read(activity)).toBeNull();
    expect(
      read({ ...acceptance, payload: { ...acceptance.payload, intentSequence: 41 } }, activity),
    ).toBeNull();
    expect(
      read(
        { ...acceptance, payload: { ...acceptance.payload, clientCorrelationId: "stale" } },
        activity,
      ),
    ).toBeNull();
    expect(read(acceptance, activity)?.phase).toBe("picked-up");
    const turnId = TurnId.make("next-turn");
    const delivered = {
      ...acceptance,
      turnId,
      kind: "provider.turn.steer.delivered",
      payload: { ...acceptance.payload, delivery: "next-turn", deliveredTurnId: turnId },
    };
    expect(read(delivered)).toMatchObject({
      phase: "submitted",
      nextTurn: true,
      turnStartedAt: null,
    });
    expect(read({ ...delivered, turnId: pending.turnId })).toBeNull();
  });
});

describe("doesClaudeSteerProcessingActivityMatchPending", () => {
  const turnId = TurnId.make("claude-processing-turn");
  const instanceId = ProviderInstanceId.make("claude-processing-instance");
  const runtimeId = "082b9e42-e836-46c4-99f0-695fce5d05f9";
  const usage = {
    provider: "claudeAgent",
    messageId: "claude-processing-message",
    intentSequence: 42,
    providerInstanceId: instanceId,
    subagentRuntimeId: runtimeId,
  };
  const activity = {
    id: EventId.make("claude-processing-observation"),
    kind: "task.progress",
    tone: "info",
    summary: "Reasoning update",
    turnId,
    sequence: 43,
    createdAt: "2026-11-08T00:00:00.000Z",
    payload: {
      taskId: `claude-turn-steer-processing:${"a".repeat(64)}`,
      nativeWorkRuntimeId: runtimeId,
      detail: "Claude began processing the submitted follow-up.",
      usage,
    },
  } satisfies OrchestrationThreadActivity;
  const pending = {
    activity,
    session: {
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      activeTurnId: turnId,
      status: "running",
      orchestrationStatus: "running",
      createdAt: activity.createdAt,
      updatedAt: activity.createdAt,
    },
    pendingMessageId: usage.messageId,
    pendingIntentSequence: 42,
    requiresIntentSequence: true,
    pendingTurnId: turnId,
    pendingProviderInstanceId: instanceId,
    pendingSubagentRuntimeId: runtimeId,
  } satisfies Parameters<typeof doesClaudeSteerProcessingActivityMatchPending>[0];

  it("requires the exact native primary owner, message and admitted attempt", () => {
    expect(doesClaudeSteerProcessingActivityMatchPending(pending)).toBe(true);
    for (const activeTurnId of [undefined, TurnId.make("next-current-turn")]) {
      // Detail snapshots can coalesce consumption with completion or the
      // next turn. This durable receipt still names the captured old turn;
      // the same native account/runtime, rather than current-turn timing,
      // establishes that it may settle this input.
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...pending,
          session: {
            ...pending.session,
            activeTurnId,
            status: activeTurnId === undefined ? "ready" : "running",
          },
        }),
      ).toBe(true);
    }
    for (const changed of [
      { messageId: "other-message" },
      { provider: "codex" },
      { providerInstanceId: "foreign-instance" },
      { subagentRuntimeId: "foreign-runtime" },
      { intentSequence: 41 },
      { intentSequence: 44 },
      { intentSequence: -1 },
      { intentSequence: Number.NaN },
      { intentSequence: undefined },
    ]) {
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...pending,
          activity: {
            ...activity,
            payload: { ...activity.payload, usage: { ...usage, ...changed } },
          },
        }),
      ).toBe(false);
    }
    for (const changed of [
      { kind: "runtime.warning" },
      { turnId: TurnId.make("foreign-turn") },
      { payload: { ...activity.payload, taskId: "ordinary-background-task" } },
      { payload: { ...activity.payload, nativeWorkRuntimeId: "foreign-runtime" } },
    ]) {
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...pending,
          activity: { ...activity, ...changed },
        }),
      ).toBe(false);
    }
    expect(
      doesClaudeSteerProcessingActivityMatchPending({
        ...pending,
        session: { ...pending.session, subagentRuntimeId: "replaced-runtime" },
      }),
    ).toBe(false);
    expect(
      doesClaudeSteerProcessingActivityMatchPending({
        ...pending,
        session: {
          ...pending.session,
          providerInstanceId: ProviderInstanceId.make("replaced-account"),
        },
      }),
    ).toBe(false);
    expect(
      doesClaudeSteerProcessingActivityMatchPending({ ...pending, pendingSubagentRuntimeId: null }),
    ).toBe(false);
    expect(
      doesClaudeSteerProcessingActivityMatchPending({ ...pending, pendingIntentSequence: null }),
    ).toBe(false);
  });

  it("retains optional-sequence compatibility only for unique exact-owner input", () => {
    const legacyUsage: Record<string, unknown> = { ...usage };
    delete legacyUsage.intentSequence;
    const legacy = {
      ...pending,
      requiresIntentSequence: false,
      activity: { ...activity, payload: { ...activity.payload, usage: legacyUsage } },
    };
    expect(doesClaudeSteerProcessingActivityMatchPending(legacy)).toBe(true);
    expect(
      doesClaudeSteerProcessingActivityMatchPending({ ...legacy, requiresIntentSequence: true }),
    ).toBe(false);
    expect(
      doesClaudeSteerProcessingActivityMatchPending({
        ...legacy,
        activity: { ...legacy.activity, sequence: 41 },
      }),
    ).toBe(false);
    let getterCalls = 0;
    const accessorUsage = Object.defineProperty({ ...legacyUsage }, "intentSequence", {
      get: () => {
        getterCalls += 1;
        return 42;
      },
    });
    expect(
      doesClaudeSteerProcessingActivityMatchPending({
        ...legacy,
        activity: { ...activity, payload: { ...activity.payload, usage: accessorUsage } },
      }),
    ).toBe(false);
    expect(getterCalls).toBe(0);
    for (const prototype of [
      { intentSequence: 42 },
      { intentSequence: undefined },
      Object.defineProperty({}, "intentSequence", {
        get: () => {
          getterCalls += 1;
          return 42;
        },
      }),
    ]) {
      const inheritedUsage = { ...legacyUsage };
      Object.setPrototypeOf(inheritedUsage, prototype);
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...legacy,
          activity: { ...activity, payload: { ...activity.payload, usage: inheritedUsage } },
        }),
      ).toBe(false);
    }
    expect(getterCalls).toBe(0);
  });

  it("requires an ACK-bound exact native input witness when a Claude steer starts a new turn", () => {
    const nextTurnId = TurnId.make("claude-processing-new-turn");
    const nextRuntimeId = "3ca776b7-f7ba-4ec9-9ad2-5f8cbdf00515";
    for (const actualRuntimeId of [runtimeId, nextRuntimeId]) {
      const nextUsage = {
        ...usage,
        subagentRuntimeId: actualRuntimeId,
        deliveryKind: "turn-start",
      };
      const next = {
        ...pending,
        activity: {
          ...activity,
          turnId: nextTurnId,
          payload: {
            ...activity.payload,
            nativeWorkRuntimeId: actualRuntimeId,
            usage: nextUsage,
          },
        },
        session: { ...pending.session, subagentRuntimeId: actualRuntimeId },
      };
      // Only the consumed input's exact intent may bridge the old turn and a
      // new native query. A current/latest turn guess or queue ACK cannot do so.
      expect(doesClaudeSteerProcessingActivityMatchPending(next)).toBe(true);
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...next,
          pendingIntentSequence: null,
          requiresIntentSequence: false,
        }),
      ).toBe(false);
      for (const changed of [
        { deliveryKind: undefined },
        { deliveryKind: "steer" },
        { deliveryKind: "unknown" },
        { intentSequence: undefined },
        { intentSequence: 41 },
        { intentSequence: 43 },
      ]) {
        expect(
          doesClaudeSteerProcessingActivityMatchPending({
            ...next,
            activity: {
              ...next.activity,
              payload: { ...next.activity.payload, usage: { ...nextUsage, ...changed } },
            },
          }),
        ).toBe(false);
      }
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...next,
          session: { ...next.session, subagentRuntimeId: "unrelated-current-runtime" },
        }),
      ).toBe(false);
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...next,
          pendingProviderInstanceId: "another-admitted-account",
        }),
      ).toBe(false);
      let getterCalls = 0;
      const accessorUsage = Object.defineProperty({ ...nextUsage }, "deliveryKind", {
        get: () => {
          getterCalls += 1;
          return "turn-start";
        },
      });
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...next,
          activity: {
            ...next.activity,
            payload: { ...next.activity.payload, usage: accessorUsage },
          },
        }),
      ).toBe(false);
      expect(getterCalls).toBe(0);
    }
    // Received malformed kind metadata cannot fall back to an old same-turn
    // receipt, even though every pre-existing owner/attempt field is valid.
    for (const deliveryKind of [undefined, null, "unknown"]) {
      expect(
        doesClaudeSteerProcessingActivityMatchPending({
          ...pending,
          activity: {
            ...activity,
            payload: { ...activity.payload, usage: { ...usage, deliveryKind } },
          },
        }),
      ).toBe(false);
    }
    let inheritedGetterCalls = 0;
    const inheritedUsage = { ...usage };
    Object.setPrototypeOf(
      inheritedUsage,
      Object.defineProperty({}, "deliveryKind", {
        get: () => {
          inheritedGetterCalls += 1;
          return "turn-start";
        },
      }),
    );
    expect(
      doesClaudeSteerProcessingActivityMatchPending({
        ...pending,
        activity: { ...activity, payload: { ...activity.payload, usage: inheritedUsage } },
      }),
    ).toBe(false);
    expect(inheritedGetterCalls).toBe(0);
  });
});

describe("doesSteerProcessingActivityMatchPending", () => {
  it("settles only the exactly correlated steer when multiple messages share a turn", () => {
    expect(
      doesSteerProcessingActivityMatchPending({
        pendingMessageId: "steer-message-a",
        processingMessageId: "steer-message-a",
        legacyTurnMatches: false,
      }),
    ).toBe(true);
    expect(
      doesSteerProcessingActivityMatchPending({
        pendingMessageId: "steer-message-b",
        processingMessageId: "steer-message-a",
        legacyTurnMatches: true,
      }),
    ).toBe(false);
  });

  it("uses turn correlation only for legacy processing activities without a message id", () => {
    expect(
      doesSteerProcessingActivityMatchPending({
        pendingMessageId: "legacy-steer",
        processingMessageId: null,
        legacyTurnMatches: true,
      }),
    ).toBe(true);
    expect(
      doesSteerProcessingActivityMatchPending({
        pendingMessageId: "legacy-steer",
        processingMessageId: null,
        legacyTurnMatches: false,
      }),
    ).toBe(false);
  });
});

describe("doesSteerFailureActivityMatchPending", () => {
  const messageId = MessageId.make("same-id-steer-retry");
  const failure = {
    id: EventId.make("steer-failure-generation-one"),
    tone: "error" as const,
    kind: "provider.turn.steer.failed",
    summary: "Provider steer failed",
    payload: { messageId, intentSequence: 41 },
    turnId: TurnId.make("turn-1"),
    sequence: 42,
    createdAt: "2026-03-29T00:01:01.000Z",
  };

  it("does not let an older same-id failure settle a newer retry generation", () => {
    expect(
      doesSteerFailureActivityMatchPending({
        activity: failure,
        pendingMessageId: messageId,
        pendingIntentSequence: 77,
        dispatchedAt: "2026-03-29T00:02:00.000Z",
      }),
    ).toBe(false);
    expect(
      doesSteerFailureActivityMatchPending({
        activity: {
          ...failure,
          payload: { messageId, intentSequence: 77 },
          createdAt: "2026-03-29T00:02:00.000Z",
        },
        pendingMessageId: messageId,
        pendingIntentSequence: 77,
        dispatchedAt: "2026-03-29T00:02:00.000Z",
      }),
    ).toBe(true);
  });

  it("uses time as the fail-closed generation fence before the dispatch receipt arrives", () => {
    expect(
      doesSteerFailureActivityMatchPending({
        activity: failure,
        pendingMessageId: messageId,
        pendingIntentSequence: null,
        dispatchedAt: "2026-03-29T00:02:00.000Z",
      }),
    ).toBe(false);
  });
});

describe("readRecoveredSteerMessageId", () => {
  it("reads the exact message from a Codex recovery receipt", () => {
    expect(
      readRecoveredSteerMessageId({
        activityKind: "provider.turn.steer.recovered",
        payload: {
          provider: "codex",
          messageId: "steer-message-recovered",
          acceptedTurnId: "turn-stale",
          recoveredTurnId: "turn-recovered",
        },
      }),
    ).toBe("steer-message-recovered");
  });

  it("rejects provider lookalikes and generic activities", () => {
    expect(
      readRecoveredSteerMessageId({
        activityKind: "provider.turn.steer.recovered",
        payload: { provider: "claudeAgent", messageId: "forged-provider" },
      }),
    ).toBeNull();
    expect(
      readRecoveredSteerMessageId({
        activityKind: "provider.turn.steer.recovered",
        payload: {
          provider: "codex",
          messageId: "incomplete-receipt",
          acceptedTurnId: "turn-stale",
        },
      }),
    ).toBeNull();
    expect(
      readRecoveredSteerMessageId({
        activityKind: "task.progress",
        payload: { provider: "codex", messageId: "wrong-kind" },
      }),
    ).toBeNull();
  });
});

describe("readDeliveredSteerMessageId", () => {
  it("accepts only the exact Codex next-turn delivery receipt", () => {
    expect(
      readDeliveredSteerMessageId({
        activityKind: "provider.turn.steer.delivered",
        payload: {
          provider: "codex",
          messageId: "steer-message-delivered",
          deliveredTurnId: "turn-delivered",
          delivery: "next-turn",
        },
      }),
    ).toBe("steer-message-delivered");

    expect(
      readDeliveredSteerMessageId({
        activityKind: "provider.turn.steer.delivered",
        payload: {
          provider: "claudeAgent",
          messageId: "wrong-provider",
          deliveredTurnId: "turn-delivered",
          delivery: "next-turn",
        },
      }),
    ).toBeNull();
    expect(
      readDeliveredSteerMessageId({
        activityKind: "provider.turn.steer.delivered",
        payload: {
          provider: "codex",
          messageId: "wrong-delivery",
          deliveredTurnId: "turn-delivered",
          delivery: "active-turn",
        },
      }),
    ).toBeNull();
    expect(
      readDeliveredSteerMessageId({
        activityKind: "provider.turn.steer.delivered",
        payload: {
          provider: "codex",
          messageId: "missing-turn",
          delivery: "next-turn",
        },
      }),
    ).toBeNull();
  });

  it("never treats a pre-I/O runtime warning as proof of delivery", () => {
    expect(
      readDeliveredSteerMessageId({
        activityKind: "runtime.warning",
        payload: {
          provider: "codex",
          messageId: "warning-only",
          delivery: "next-turn",
        },
      }),
    ).toBeNull();
  });
});

describe("deriveRetryableSteerReplayCandidates", () => {
  const sourceMessageId = MessageId.make("durable-retry-message");
  const failedTurnId = TurnId.make("turn-review");
  const canonicalMessage = {
    id: sourceMessageId,
    role: "user" as const,
    text: "Please retry this exact prompt",
    attachments: [
      {
        type: "image" as const,
        id: "durable-image",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 128,
        previewUrl: "/attachments/durable-image",
      },
    ],
    turnId: failedTurnId,
    createdAt: "2026-03-29T00:01:00.000Z",
    streaming: false,
  };
  const retryableFailure = {
    id: EventId.make("retryable-steer-failure"),
    tone: "error" as const,
    kind: "provider.turn.steer.failed",
    summary: "Codex could not steer this active turn",
    payload: {
      provider: "codex",
      messageId: sourceMessageId,
      retryableFollowUp: true,
      codexNonSteerableTurnKind: "review",
    },
    turnId: failedTurnId,
    sequence: 1,
    createdAt: "2026-03-29T00:01:01.000Z",
  };

  it("reconstructs one exact same-thread retry with canonical content after reload", () => {
    const thread = {
      ...makeThread(),
      messages: [canonicalMessage],
      // Repeated delivery of the same durable failure must not manufacture
      // duplicate shelf rows after reconnect or snapshot replay.
      activities: [
        retryableFailure,
        {
          ...retryableFailure,
          id: EventId.make("retryable-steer-failure-replayed"),
          sequence: 2,
          createdAt: "2026-03-29T00:01:02.000Z",
        },
      ],
    };

    const candidates = deriveRetryableSteerReplayCandidates({ thread });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.failure).toEqual({
      messageId: sourceMessageId,
      intentSequence: null,
      turnKind: "review",
    });
    expect(candidates[0]?.message.text).toBe(canonicalMessage.text);
    expect(candidates[0]?.message.attachments).toEqual(canonicalMessage.attachments);
    expect(candidates[0]?.failedAt).toBe("2026-03-29T00:01:02.000Z");

    expect(
      deriveRetryableSteerReplayCandidates({
        thread,
        existingSourceMessageIds: new Set([sourceMessageId]),
      }),
    ).toEqual([]);
  });

  it("ignores warning lookalikes and suppresses failures with a later trusted receipt", () => {
    const warning = {
      id: EventId.make("pre-io-runtime-warning"),
      tone: "info" as const,
      kind: "runtime.warning",
      summary: "Provider request will be retried",
      payload: {
        provider: "codex",
        messageId: sourceMessageId,
        retryableFollowUp: true,
        delivery: "next-turn",
      },
      turnId: failedTurnId,
      sequence: 2,
      createdAt: "2026-03-29T00:01:02.000Z",
    };
    const delivered = {
      id: EventId.make("durable-steer-delivery"),
      tone: "info" as const,
      kind: "provider.turn.steer.delivered",
      summary: "Codex accepted the retry as its next turn",
      payload: {
        provider: "codex",
        messageId: sourceMessageId,
        deliveredTurnId: "turn-retry",
        delivery: "next-turn",
      },
      turnId: TurnId.make("turn-retry"),
      sequence: 3,
      createdAt: "2026-03-29T00:01:03.000Z",
    };

    expect(
      deriveRetryableSteerReplayCandidates({
        thread: {
          ...makeThread(),
          messages: [canonicalMessage],
          activities: [warning],
        },
      }),
    ).toEqual([]);
    expect(
      deriveRetryableSteerReplayCandidates({
        thread: {
          ...makeThread(),
          messages: [canonicalMessage],
          activities: [retryableFailure, warning, delivered],
        },
      }),
    ).toEqual([]);
  });

  it("does not reconstruct an older failure after a same-id retry updated the message", () => {
    expect(
      deriveRetryableSteerReplayCandidates({
        thread: {
          ...makeThread(),
          messages: [
            {
              ...canonicalMessage,
              completedAt: "2026-03-29T00:02:00.000Z",
            },
          ],
          activities: [retryableFailure],
        },
      }),
    ).toEqual([]);

    const currentFailure = {
      ...retryableFailure,
      id: EventId.make("retryable-steer-failure-generation-two"),
      payload: { ...retryableFailure.payload, intentSequence: 77 },
      sequence: 78,
      createdAt: "2026-03-29T00:02:00.000Z",
    };
    expect(
      deriveRetryableSteerReplayCandidates({
        thread: {
          ...makeThread(),
          messages: [
            {
              ...canonicalMessage,
              completedAt: "2026-03-29T00:02:00.000Z",
            },
          ],
          activities: [retryableFailure, currentFailure],
        },
      })[0]?.failure,
    ).toEqual({ messageId: sourceMessageId, intentSequence: 77, turnKind: "review" });
  });
});

describe("legacy aggregate-root steer retry eligibility", () => {
  const turnId = TurnId.make("root-completed-children-running");
  const failedAt = "2026-09-23T10:43:41.000Z";
  const completion = {
    id: EventId.make("root-completion-deferred"),
    tone: "info" as const,
    kind: "runtime.warning",
    summary: "Runtime warning",
    payload: {
      message: "Codex root turn completed; waiting for 3 routed subagent threads.",
      detail: { rootCompletedAt: "2026-09-23T10:36:52.000Z", childThreadCount: 3 },
    },
    turnId,
    sequence: 1,
    createdAt: "2026-09-23T10:36:52.000Z",
  };
  const failure = {
    id: EventId.make("legacy-root-steer-failure"),
    tone: "error" as const,
    kind: "provider.turn.steer.failed",
    summary: "Provider steer queued",
    payload: {
      messageId: MessageId.make("legacy-root-steer-message"),
      intentSequence: 12,
      retryableFollowUp: true,
      recoveryBarrier: "newer-turn-active",
    },
    turnId,
    sequence: 13,
    createdAt: failedAt,
  };
  const makeRunningThread = (): Thread => ({
    ...makeThread(),
    latestTurn: {
      turnId,
      state: "running",
      requestedAt: "2026-09-23T09:19:00.000Z",
      startedAt: "2026-09-23T09:19:01.000Z",
      completedAt: null,
      assistantMessageId: null,
    },
    session: {
      status: "running",
      orchestrationStatus: "running",
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeTurnId: turnId,
      createdAt: "2026-09-23T09:19:00.000Z",
      updatedAt: failedAt,
    },
    activities: [completion, failure],
  });

  it("retains exact legacy failure identity and permits a server recheck after root completion", () => {
    const retry = readRetryableSteerFailure(failure)?.legacyRootCompletionRetry;
    expect(retry).toEqual({ turnId, failedAt });
    expect(canRetryLegacyCodexRootCompletion({ thread: makeRunningThread(), retry })).toBe(true);
  });

  it("does not turn the corrected server rejection into another automatic retry", () => {
    const nextFailure = {
      ...failure,
      payload: { ...failure.payload, recoveryBarrier: "active-turn-not-idle", intentSequence: 20 },
    };
    const retry = readRetryableSteerFailure(nextFailure)?.legacyRootCompletionRetry;
    expect(retry).toBeUndefined();
    expect(canRetryLegacyCodexRootCompletion({ thread: makeRunningThread(), retry })).toBe(false);
  });

  it("keeps newer turns, Stop, another provider and unrelated warnings blocked", () => {
    const retry = readRetryableSteerFailure(failure)?.legacyRootCompletionRetry;
    const thread = makeRunningThread();
    const newerTurn = TurnId.make("newer-root");
    const variants: Thread[] = [
      { ...thread, session: { ...thread.session!, activeTurnId: newerTurn } },
      { ...thread, latestTurn: { ...thread.latestTurn!, turnId: newerTurn } },
      {
        ...thread,
        session: { ...thread.session!, status: "closed", orchestrationStatus: "stopped" },
      },
      {
        ...thread,
        session: { ...thread.session!, provider: ProviderDriverKind.make("claudeAgent") },
      },
      {
        ...thread,
        activities: [
          { ...completion, payload: { ...completion.payload, message: "Root completed" } },
        ],
      },
      { ...thread, activities: [{ ...completion, turnId: newerTurn }] },
      { ...thread, activities: [{ ...completion, createdAt: "2026-09-23T10:44:00.000Z" }] },
      {
        ...thread,
        activities: [completion, { ...failure, kind: "provider.turn.interrupt.completed" }],
      },
    ];
    for (const candidate of variants) {
      expect(canRetryLegacyCodexRootCompletion({ thread: candidate, retry })).toBe(false);
    }
  });

  it("rejects malformed and missing completion metadata", () => {
    const retry = readRetryableSteerFailure(failure)?.legacyRootCompletionRetry;
    for (const detail of [
      undefined,
      {},
      { rootCompletedAt: "invalid", childThreadCount: 3 },
      { rootCompletedAt: completion.createdAt, childThreadCount: 0 },
    ]) {
      const thread = {
        ...makeRunningThread(),
        activities: [{ ...completion, payload: { ...completion.payload, detail } }],
      };
      expect(canRetryLegacyCodexRootCompletion({ thread, retry })).toBe(false);
    }
  });
});

describe("shouldBackpressurePendingSteerDispatch", () => {
  it("preserves all 64 admitted entries and queues every excess steer without eviction", () => {
    const pending: string[] = [];
    const backpressured: string[] = [];
    for (let index = 0; index < 130; index += 1) {
      const messageId = `steer-${index}`;
      if (shouldBackpressurePendingSteerDispatch(pending.length)) {
        backpressured.push(messageId);
      } else {
        pending.push(messageId);
      }
    }

    expect(pending).toEqual(Array.from({ length: 64 }, (_, index) => `steer-${index}`));
    expect(backpressured).toEqual(Array.from({ length: 66 }, (_, index) => `steer-${index + 64}`));
    expect(new Set([...pending, ...backpressured]).size).toBe(130);
  });
});

describe("restoreCanonicalRetryImages", () => {
  it("restores canonical document handles without downloading or silently counting them as missing images", async () => {
    const attachment = {
      type: "file" as const,
      id: "copy",
      name: "source.html",
      mimeType: "text/html",
      sizeBytes: 12,
    };
    const fetcher = vi.fn(fetchBoundedRetryImage);
    expect(await restoreCanonicalRetryImages([attachment], fetcher)).toEqual({
      images: [],
      files: [attachment],
      unavailableCount: 0,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      deriveComposerSendState({ prompt: "", imageCount: 0, fileCount: 1 }).hasSendableContent,
    ).toBe(true);
    expect(
      mergePendingSteerSnapshotsForInterruptedTurn([
        { promptText: "", images: [], files: [attachment] },
      ])?.files,
    ).toEqual([attachment]);
  });
  it("restores a bounded canonical image into a resendable File", async () => {
    const restored = await restoreCanonicalRetryImages(
      [
        {
          type: "image",
          id: "attachment-restored",
          name: "restored.png",
          mimeType: "image/png",
          sizeBytes: 4,
          previewUrl: "/attachments/attachment-restored",
        },
      ],
      fetchBoundedRetryImage,
    );

    expect(restored.unavailableCount).toBe(0);
    expect(restored.images).toHaveLength(1);
    expect(restored.images[0]).toMatchObject({
      id: "attachment-restored",
      name: "restored.png",
      mimeType: "image/png",
      sizeBytes: 4,
      previewUrl: "/attachments/attachment-restored",
    });
    expect(restored.images[0]?.file).toBeInstanceOf(File);
    expect(new Uint8Array(await restored.images[0]!.file.arrayBuffer())).toEqual(
      new Uint8Array([137, 80, 78, 71]),
    );
  });

  it("fails unavailable, rejected, and oversized attachments closed", async () => {
    const fetcher = vi.fn(fetchUnavailableRetryImage);

    const restored = await restoreCanonicalRetryImages(
      [
        {
          type: "image",
          id: "attachment-no-preview",
          name: "no-preview.png",
          mimeType: "image/png",
          sizeBytes: 4,
        },
        {
          type: "image",
          id: "attachment-unreachable",
          name: "unreachable.png",
          mimeType: "image/png",
          sizeBytes: 4,
          previewUrl: "/attachments/unreachable",
        },
        {
          type: "image",
          id: "attachment-oversized",
          name: "oversized.png",
          mimeType: "image/png",
          sizeBytes: 4,
          previewUrl: "/attachments/oversized",
        },
      ],
      fetcher,
    );

    expect(restored).toEqual({ images: [], files: [], unavailableCount: 3 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("isSteerProcessingActivityTimely", () => {
  it("accepts exact message correlation despite client/server clock skew", () => {
    expect(
      isSteerProcessingActivityTimely({
        processingMessageId: "exact-message",
        activityCreatedAt: "2026-01-01T00:00:00.000Z",
        dispatchedAt: "2026-01-01T00:05:00.000Z",
      }),
    ).toBe(true);
  });

  it("retains the timestamp guard for legacy uncorrelated activities", () => {
    expect(
      isSteerProcessingActivityTimely({
        processingMessageId: null,
        activityCreatedAt: "2026-01-01T00:00:00.000Z",
        dispatchedAt: "2026-01-01T00:05:00.000Z",
      }),
    ).toBe(false);
  });
});

describe("readSteerProcessingMessageId", () => {
  it("prefers an explicit message id and supports nested runtime metadata", () => {
    expect(
      readSteerProcessingMessageId({
        messageId: "explicit-message",
        usage: { messageId: "nested-message" },
      }),
    ).toBe("explicit-message");
    expect(readSteerProcessingMessageId({ usage: { messageId: "nested-message" } })).toBe(
      "nested-message",
    );
  });
});

describe("resolveSendEnvMode", () => {
  it("keeps worktree mode for git repositories", () => {
    expect(resolveSendEnvMode({ requestedEnvMode: "worktree", isGitRepo: true })).toBe("worktree");
  });

  it("forces local mode for non-git repositories", () => {
    expect(resolveSendEnvMode({ requestedEnvMode: "worktree", isGitRepo: false })).toBe("local");
    expect(resolveSendEnvMode({ requestedEnvMode: "local", isGitRepo: false })).toBe("local");
  });
});

describe("shouldPinTimelineToEndForLocalMessage", () => {
  it("always pins local user submissions to the conversation tail", () => {
    expect(shouldPinTimelineToEndForLocalMessage()).toBe(true);
  });
});

describe("resolveFollowUpQueuePhase", () => {
  it("treats a completed active turn as ready even when the session status is still running", () => {
    const turnId = TurnId.make("turn-completed");

    expect(
      resolveFollowUpQueuePhase({
        phase: "running",
        latestTurn: {
          turnId,
          state: "completed",
          requestedAt: "2026-03-29T00:01:00.000Z",
          startedAt: "2026-03-29T00:01:01.000Z",
          completedAt: "2026-03-29T00:01:30.000Z",
          assistantMessageId: null,
        },
        activeTurnId: turnId,
      }),
    ).toBe("ready");
  });

  it("trusts visible turn completion even when the provider active turn id is stale", () => {
    expect(
      resolveFollowUpQueuePhase({
        phase: "running",
        latestTurn: {
          turnId: TurnId.make("turn-completed"),
          state: "completed",
          requestedAt: "2026-03-29T00:01:00.000Z",
          startedAt: "2026-03-29T00:01:01.000Z",
          completedAt: "2026-03-29T00:01:30.000Z",
          assistantMessageId: null,
        },
        activeTurnId: TurnId.make("stale-provider-turn"),
      }),
    ).toBe("ready");
  });

  it("keeps a post-completion running session with no active turn non-dispatchable", () => {
    const completedAt = "2026-03-29T00:01:30.000Z";

    expect(
      resolveFollowUpQueuePhase({
        phase: "running",
        latestTurn: {
          turnId: TurnId.make("turn-completed"),
          state: "completed",
          requestedAt: "2026-03-29T00:01:00.000Z",
          startedAt: "2026-03-29T00:01:01.000Z",
          completedAt,
          assistantMessageId: null,
        },
        activeTurnId: null,
        sessionUpdatedAt: "2026-03-29T00:01:31.000Z",
      }),
    ).toBe("running");
  });
});

describe("shouldWriteThreadErrorToCurrentServerThread", () => {
  it("routes errors to the active server thread when route and target match", () => {
    const threadId = ThreadId.make("thread-1");
    const routeThreadRef = scopeThreadRef(localEnvironmentId, threadId);

    expect(
      shouldWriteThreadErrorToCurrentServerThread({
        serverThread: {
          environmentId: localEnvironmentId,
          id: threadId,
        },
        routeThreadRef,
        targetThreadId: threadId,
      }),
    ).toBe(true);
  });

  it("does not route draft-thread errors into server-backed state", () => {
    const threadId = ThreadId.make("thread-1");

    expect(
      shouldWriteThreadErrorToCurrentServerThread({
        serverThread: undefined,
        routeThreadRef: scopeThreadRef(localEnvironmentId, threadId),
        targetThreadId: threadId,
      }),
    ).toBe(false);
  });
});

const makeThread = (input?: {
  id?: ThreadId;
  latestTurn?: {
    turnId: TurnId;
    state: "running" | "completed";
    requestedAt: string;
    startedAt: string | null;
    completedAt: string | null;
  } | null;
}): Thread => ({
  id: input?.id ?? ThreadId.make("thread-1"),
  environmentId: localEnvironmentId,
  codexThreadId: null,
  projectId: ProjectId.make("project-1"),
  title: "Thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  session: null,
  messages: [],
  proposedPlans: [],
  error: null,
  createdAt: "2026-03-29T00:00:00.000Z",
  archivedAt: null,
  updatedAt: "2026-03-29T00:00:00.000Z",
  latestTurn: input?.latestTurn
    ? {
        ...input.latestTurn,
        assistantMessageId: null,
      }
    : null,
  branch: null,
  worktreePath: null,
  turnDiffSummaries: [],
  activities: [],
});

function setStoreThreads(threads: ReadonlyArray<ReturnType<typeof makeThread>>) {
  const projectId = ProjectId.make("project-1");
  const environmentState: EnvironmentState = {
    projectIds: [projectId],
    projectById: {
      [projectId]: {
        id: projectId,
        environmentId: localEnvironmentId,
        name: "Project",
        cwd: "/tmp/project",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        createdAt: "2026-03-29T00:00:00.000Z",
        updatedAt: "2026-03-29T00:00:00.000Z",
        scripts: [],
      },
    },
    threadIds: threads.map((thread) => thread.id),
    threadIdsByProjectId: {
      [projectId]: threads.map((thread) => thread.id),
    },
    threadShellById: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        {
          id: thread.id,
          environmentId: thread.environmentId,
          codexThreadId: thread.codexThreadId,
          projectId: thread.projectId,
          title: thread.title,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          error: thread.error,
          createdAt: thread.createdAt,
          archivedAt: thread.archivedAt,
          updatedAt: thread.updatedAt,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
        },
      ]),
    ),
    threadSessionById: Object.fromEntries(threads.map((thread) => [thread.id, thread.session])),
    threadTurnStateById: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        {
          latestTurn: thread.latestTurn,
          ...(thread.pendingSourceProposedPlan
            ? { pendingSourceProposedPlan: thread.pendingSourceProposedPlan }
            : {}),
        },
      ]),
    ),
    messageIdsByThreadId: Object.fromEntries(
      threads.map((thread) => [thread.id, thread.messages.map((message) => message.id)]),
    ),
    messageByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        Object.fromEntries(thread.messages.map((message) => [message.id, message])),
      ]),
    ),
    activityIdsByThreadId: Object.fromEntries(
      threads.map((thread) => [thread.id, thread.activities.map((activity) => activity.id)]),
    ),
    activityByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        Object.fromEntries(thread.activities.map((activity) => [activity.id, activity])),
      ]),
    ),
    proposedPlanIdsByThreadId: Object.fromEntries(
      threads.map((thread) => [thread.id, thread.proposedPlans.map((plan) => plan.id)]),
    ),
    proposedPlanByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        Object.fromEntries(thread.proposedPlans.map((plan) => [plan.id, plan])),
      ]),
    ),
    turnDiffIdsByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        thread.turnDiffSummaries.map((summary) => summary.turnId),
      ]),
    ),
    turnDiffSummaryByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        Object.fromEntries(thread.turnDiffSummaries.map((summary) => [summary.turnId, summary])),
      ]),
    ),
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
  useStore.setState({
    activeEnvironmentId: localEnvironmentId,
    environmentStateById: {
      [localEnvironmentId]: environmentState,
    },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setStoreThreads([]);
});

describe("waitForStartedServerThread", () => {
  it("resolves immediately when the thread is already started", async () => {
    const threadId = ThreadId.make("thread-started");
    setStoreThreads([
      makeThread({
        id: threadId,
        latestTurn: {
          turnId: TurnId.make("turn-started"),
          state: "running",
          requestedAt: "2026-03-29T00:00:01.000Z",
          startedAt: "2026-03-29T00:00:01.000Z",
          completedAt: null,
        },
      }),
    ]);

    await expect(
      waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId)),
    ).resolves.toBe(true);
  });

  it("waits for the thread to start via subscription updates", async () => {
    const threadId = ThreadId.make("thread-wait");
    setStoreThreads([makeThread({ id: threadId })]);

    const promise = waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId), 500);

    setStoreThreads([
      makeThread({
        id: threadId,
        latestTurn: {
          turnId: TurnId.make("turn-started"),
          state: "running",
          requestedAt: "2026-03-29T00:00:01.000Z",
          startedAt: "2026-03-29T00:00:01.000Z",
          completedAt: null,
        },
      }),
    ]);

    await expect(promise).resolves.toBe(true);
  });

  it("handles the thread starting between the initial read and subscription setup", async () => {
    const threadId = ThreadId.make("thread-race");
    setStoreThreads([makeThread({ id: threadId })]);

    const originalSubscribe = useStore.subscribe.bind(useStore);
    let raced = false;
    vi.spyOn(useStore, "subscribe").mockImplementation((listener) => {
      if (!raced) {
        raced = true;
        setStoreThreads([
          makeThread({
            id: threadId,
            latestTurn: {
              turnId: TurnId.make("turn-race"),
              state: "running",
              requestedAt: "2026-03-29T00:00:01.000Z",
              startedAt: "2026-03-29T00:00:01.000Z",
              completedAt: null,
            },
          }),
        ]);
      }
      return originalSubscribe(listener);
    });

    await expect(
      waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId), 500),
    ).resolves.toBe(true);
  });

  it("returns false after the timeout when the thread never starts", async () => {
    vi.useFakeTimers();

    const threadId = ThreadId.make("thread-timeout");
    setStoreThreads([makeThread({ id: threadId })]);
    const promise = waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId), 500);

    await vi.advanceTimersByTimeAsync(500);

    await expect(promise).resolves.toBe(false);
  });
});

describe("hasServerAcknowledgedLocalDispatch", () => {
  const projectId = ProjectId.make("project-1");
  const previousLatestTurn = {
    turnId: TurnId.make("turn-1"),
    state: "completed" as const,
    requestedAt: "2026-03-29T00:00:00.000Z",
    startedAt: "2026-03-29T00:00:01.000Z",
    completedAt: "2026-03-29T00:00:10.000Z",
    assistantMessageId: null,
  };

  const previousSession = {
    provider: ProviderDriverKind.make("codex"),
    status: "ready" as const,
    createdAt: "2026-03-29T00:00:00.000Z",
    updatedAt: "2026-03-29T00:00:10.000Z",
    orchestrationStatus: "idle" as const,
  };

  it("does not clear local dispatch before server state changes", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestTurn: previousLatestTurn,
        session: previousSession,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("clears local dispatch when a new turn is already settled", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestTurn: {
          ...previousLatestTurn,
          turnId: TurnId.make("turn-2"),
          requestedAt: "2026-03-29T00:01:00.000Z",
          startedAt: "2026-03-29T00:01:01.000Z",
          completedAt: "2026-03-29T00:01:30.000Z",
        },
        session: {
          ...previousSession,
          updatedAt: "2026-03-29T00:01:30.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("clears local dispatch when the latest turn settled after dispatch even if fields already match", () => {
    const completedLatestTurn = {
      ...previousLatestTurn,
      turnId: TurnId.make("turn-2"),
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: "2026-03-29T00:01:01.000Z",
      completedAt: "2026-03-29T00:01:30.000Z",
    };
    const completedSession = {
      ...previousSession,
      updatedAt: "2026-03-29T00:01:30.000Z",
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch: {
          startedAt: "2026-03-29T00:01:10.000Z",
          preparingWorktree: false,
          latestTurnTurnId: completedLatestTurn.turnId,
          latestTurnRequestedAt: completedLatestTurn.requestedAt,
          latestTurnStartedAt: completedLatestTurn.startedAt,
          latestTurnCompletedAt: completedLatestTurn.completedAt,
          sessionOrchestrationStatus: completedSession.orchestrationStatus,
          sessionUpdatedAt: completedSession.updatedAt,
        },
        phase: "ready",
        latestTurn: completedLatestTurn,
        session: completedSession,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("does not clear local dispatch while the session is running a newer turn than latestTurn", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestTurn: previousLatestTurn,
        session: {
          ...previousSession,
          status: "running",
          orchestrationStatus: "running",
          activeTurnId: TurnId.make("turn-2"),
          updatedAt: "2026-03-29T00:01:00.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("does not clear local dispatch while the session is running but latestTurn has not advanced yet", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestTurn: previousLatestTurn,
        session: {
          ...previousSession,
          status: "running",
          orchestrationStatus: "running",
          activeTurnId: undefined,
          updatedAt: "2026-03-29T00:01:00.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("clears local dispatch once the running latestTurn matches the active session turn", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestTurn: {
          ...previousLatestTurn,
          turnId: TurnId.make("turn-2"),
          state: "running",
          requestedAt: "2026-03-29T00:01:00.000Z",
          startedAt: "2026-03-29T00:01:01.000Z",
          completedAt: null,
        },
        session: {
          ...previousSession,
          status: "running",
          orchestrationStatus: "running",
          activeTurnId: TurnId.make("turn-2"),
          updatedAt: "2026-03-29T00:01:01.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("clears local dispatch when the session changes without an observed running phase", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestTurn: previousLatestTurn,
        session: {
          ...previousSession,
          updatedAt: "2026-03-29T00:00:11.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });
});
