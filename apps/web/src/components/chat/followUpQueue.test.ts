import { describe, expect, it } from "vitest";
import { ProviderDriverKind, ProviderInstanceId, TurnId } from "@cafecode/contracts";

import {
  canAutoStartQueuedFollowUpTurn,
  canDispatchRunningQueuedFollowUp,
  canStartQueuedFollowUpTurn,
  canSteerMuseToThread,
  canSteerPriorityToSession,
  canExpandQueuedFollowUpText,
  decideQueuedFollowUpAction,
  decideFollowUpDelivery,
  hasQueuedFollowUpDispatchBeenObserved,
  isLiveSteerAvailableForThread,
  previewQueuedFollowUpText,
  queuedFollowUpActionLabel,
  queuedFollowUpActionTitle,
  rekeyQueuedFollowUpsForActiveThread,
  selectQueuedFollowUpDispatchCandidate,
} from "./followUpQueue";

describe("followUpQueue", () => {
  type TestQueuedFollowUp = {
    id: string;
    threadId: string;
    blockedReason: string | null;
    promptText?: string;
  };

  it("queues Muse input if the selection or the owner changes during preparation", () => {
    const provider = ProviderDriverKind.make("muse");
    const instanceId = ProviderInstanceId.make("studio");
    const session = {
      provider,
      providerInstanceId: instanceId,
      activeTurnId: TurnId.make("running"),
      status: "running",
      orchestrationStatus: "running",
      createdAt: "opened",
      updatedAt: "updated",
      subagentRuntimeId: "primary",
    } as const;
    const snapshot = {
      provider,
      runtimeMode: "full-access",
      interactionMode: "default",
      modelSelection: {
        instanceId,
        model: "muse-ember-1.1",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    } as const;
    const thread = {
      ...snapshot,
      session,
      latestTurn: {
        turnId: session.activeTurnId,
        state: "running",
        requestedAt: "requested",
        startedAt: "started",
        completedAt: null,
        assistantMessageId: null,
      },
    } as const;
    expect(canSteerMuseToThread(snapshot, session, thread)).toBe(true);
    for (const change of [
      { provider: ProviderDriverKind.make("codex") },
      { providerInstanceId: ProviderInstanceId.make("foreign") },
      { subagentRuntimeId: null },
      { subagentRuntimeId: "replacement" },
      { activeTurnId: TurnId.make("replacement") },
      { status: "ready" as const },
    ]) {
      expect(
        canSteerMuseToThread(snapshot, session, { ...thread, session: { ...session, ...change } }),
      ).toBe(false);
    }
    for (const change of [
      { instanceId: ProviderInstanceId.make("other") },
      { model: "another-model" },
      { options: [{ id: "reasoningEffort", value: "max" }] },
    ]) {
      expect(
        canSteerMuseToThread(
          {
            ...snapshot,
            modelSelection: { ...snapshot.modelSelection, ...change },
          },
          session,
          thread,
        ),
      ).toBe(false);
    }
    expect(canSteerMuseToThread({ ...snapshot, deliveryPriority: "now" }, session, thread)).toBe(
      false,
    );
    expect(
      canSteerMuseToThread(
        { ...snapshot, provider: ProviderDriverKind.make("codex") },
        session,
        thread,
      ),
    ).toBe(false);
  });

  describe("Claude priority account admission", () => {
    const selectedAccount = ProviderInstanceId.make("claude-personal");
    const otherAccount = ProviderInstanceId.make("claude-work");

    it.each(["now", "next", "later"] as const)(
      "admits %s only for the captured Claude account and keeps queued priority intact",
      (deliveryPriority) => {
        const snapshot = Object.freeze({
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection: Object.freeze({ instanceId: selectedAccount }),
          deliveryPriority,
          promptText: "Handle the selected account's message",
        });
        const sameAccount = {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: selectedAccount,
        };
        expect(canSteerPriorityToSession(snapshot, sameAccount)).toBe(true);
        expect(
          decideFollowUpDelivery({
            phase: "running",
            requestedSteer: true,
            liveSteerSupported: canSteerPriorityToSession(snapshot, sameAccount),
          }),
        ).toBe("steer");

        for (const session of [
          { provider: ProviderDriverKind.make("claudeAgent"), providerInstanceId: otherAccount },
          { provider: ProviderDriverKind.make("codex"), providerInstanceId: selectedAccount },
          { provider: ProviderDriverKind.make("grok"), providerInstanceId: selectedAccount },
          { provider: ProviderDriverKind.make("claudeAgent") },
          null,
          undefined,
        ]) {
          const admitted = canSteerPriorityToSession(snapshot, session);
          expect(admitted).toBe(false);
          expect(
            decideFollowUpDelivery({
              phase: "running",
              requestedSteer: true,
              liveSteerSupported: admitted,
            }),
          ).toBe("queue");
          // Admission never strips urgency or substitutes the native account.
          // The queued object can be sent normally once its account is idle.
          expect(snapshot).toEqual({
            provider: "claudeAgent",
            modelSelection: { instanceId: selectedAccount },
            deliveryPriority,
            promptText: "Handle the selected account's message",
          });
          expect(
            decideFollowUpDelivery({
              phase: "ready",
              requestedSteer: true,
              liveSteerSupported: admitted,
            }),
          ).toBe("send");
        }
      },
    );

    it.each(["codex", "grok"] as const)("rejects stale priority on a %s snapshot", (provider) => {
      expect(
        canSteerPriorityToSession(
          {
            provider: ProviderDriverKind.make(provider),
            modelSelection: { instanceId: selectedAccount },
            deliveryPriority: "now",
          },
          { provider: ProviderDriverKind.make(provider), providerInstanceId: selectedAccount },
        ),
      ).toBe(false);
    });

    it("rechecks the captured turn and runtime after asynchronous preparation", () => {
      const snapshot = Object.freeze({
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: Object.freeze({ instanceId: selectedAccount }),
        deliveryPriority: "next" as const,
      });
      const admittedSession = {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: selectedAccount,
        activeTurnId: TurnId.make("turn-at-admission"),
        subagentRuntimeId: "runtime-at-admission",
        createdAt: "2026-10-07T00:00:00.000Z",
      };
      expect(canSteerPriorityToSession(snapshot, { ...admittedSession }, admittedSession)).toBe(
        true,
      );
      for (const currentSession of [
        { ...admittedSession, providerInstanceId: otherAccount },
        { ...admittedSession, activeTurnId: TurnId.make("replacement-turn") },
        { ...admittedSession, subagentRuntimeId: "replacement-runtime" },
        { ...admittedSession, subagentRuntimeId: null },
        { ...admittedSession, createdAt: "2026-10-07T01:00:00.000Z" },
        { provider: admittedSession.provider, providerInstanceId: selectedAccount },
        null,
      ]) {
        expect(canSteerPriorityToSession(snapshot, currentSession, admittedSession)).toBe(false);
      }
      // Older sessions can lack runtime identity, but a known exact turn is
      // still required; a missing turn cannot authorize priority delivery.
      const legacySession = { ...admittedSession, subagentRuntimeId: null };
      expect(canSteerPriorityToSession(snapshot, legacySession, legacySession)).toBe(true);
      const noTurn = { provider: admittedSession.provider, providerInstanceId: selectedAccount };
      expect(canSteerPriorityToSession(snapshot, noTurn, noTurn)).toBe(false);
      expect(snapshot.deliveryPriority).toBe("next");
      expect(snapshot.modelSelection.instanceId).toBe(selectedAccount);
    });

    it("preserves ordinary steering of the active session without an explicit priority", () => {
      const snapshot = {
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: { instanceId: selectedAccount },
      };
      const session = {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: otherAccount,
      };
      expect(canSteerPriorityToSession(snapshot, session)).toBe(true);
      expect(
        decideFollowUpDelivery({
          phase: "running",
          requestedSteer: true,
          liveSteerSupported: canSteerPriorityToSession(snapshot, session),
        }),
      ).toBe("steer");
    });
  });

  describe("running follow-up admission", () => {
    const runningInput = {
      phase: "running" as const,
      sessionRunning: true,
      firstItemBlocked: false,
      automaticSteerRetryBlocked: false,
      isConnecting: false,
      isEnvironmentUnavailable: false,
      isDispatchInFlight: false,
    };

    it("admits the next steer after the first request settles without waiting for processing", () => {
      const acceptedMessageIds: string[] = [];
      const admit = (messageId: string) => {
        if (canDispatchRunningQueuedFollowUp(runningInput)) {
          acceptedMessageIds.push(messageId);
        }
      };

      admit("first-steer");
      // There has been no provider-processing or terminal event: the first
      // accepted row remains pending while a second explicit steer is sent.
      admit("second-steer");
      expect(acceptedMessageIds).toEqual(["first-steer", "second-steer"]);
    });

    it.each([
      { phase: "ready" as const },
      { sessionRunning: false },
      { firstItemBlocked: true },
      { automaticSteerRetryBlocked: true },
      { isConnecting: true },
      { isEnvironmentUnavailable: true },
      { isDispatchInFlight: true },
    ])("preserves real dispatch and lifecycle barriers: %j", (barrier) => {
      expect(canDispatchRunningQueuedFollowUp({ ...runningInput, ...barrier })).toBe(false);
    });
  });

  it("sends normally when idle even if steer was requested", () => {
    expect(
      decideFollowUpDelivery({
        phase: "ready",
        requestedSteer: true,
        liveSteerSupported: true,
      }),
    ).toBe("send");
  });

  it("sends an account switch immediately but never promotes a steer to a switch", () => {
    const pending = {
      phase: "running",
      explicitAccountSwitch: true,
      liveSteerSupported: false,
    } as const;
    expect(decideFollowUpDelivery({ ...pending, requestedSteer: false })).toBe("send");
    expect(decideFollowUpDelivery({ ...pending, requestedSteer: true })).toBe("queue");
  });

  it("queues normal submit while a turn is running", () => {
    expect(
      decideFollowUpDelivery({
        phase: "running",
        requestedSteer: false,
        liveSteerSupported: true,
      }),
    ).toBe("queue");
  });

  it("steers a running turn only when provider support is explicit", () => {
    expect(
      decideFollowUpDelivery({
        phase: "running",
        requestedSteer: true,
        liveSteerSupported: true,
      }),
    ).toBe("steer");
    expect(
      decideFollowUpDelivery({
        phase: "running",
        requestedSteer: true,
        liveSteerSupported: false,
      }),
    ).toBe("queue");
  });

  it("keeps Codex live steer available while the active turn is running", () => {
    expect(
      isLiveSteerAvailableForThread({
        liveSteerSupported: true,
        provider: "codex",
        activeTurnId: "turn-1",
        latestTurn: { turnId: "turn-1", state: "running" },
      }),
    ).toBe(true);

    expect(
      isLiveSteerAvailableForThread({
        liveSteerSupported: true,
        provider: "codex",
        activeTurnId: "turn-1",
        latestTurn: { turnId: "turn-2", state: "running" },
      }),
    ).toBe(false);

    expect(
      isLiveSteerAvailableForThread({
        liveSteerSupported: true,
        provider: "claudeAgent",
        activeTurnId: "turn-1",
        latestTurn: { turnId: "turn-1", state: "running" },
      }),
    ).toBe(true);
  });

  it("normalizes queue preview text", () => {
    expect(previewQueuedFollowUpText("  fix\n\nthis   next  ")).toBe("fix this next");
    expect(previewQueuedFollowUpText("   ")).toBe("Image-only follow-up");
  });

  it("only expands queued prompts that need a detail view", () => {
    expect(canExpandQueuedFollowUpText("say yes")).toBe(false);
    expect(canExpandQueuedFollowUpText("first line\nsecond line")).toBe(true);
    expect(
      canExpandQueuedFollowUpText(
        "This queued follow-up is intentionally long enough that the collapsed row is likely to truncate it before the user can read the full text.",
      ),
    ).toBe(true);
  });

  it("chooses a concrete queued-item action instead of silently no-oping", () => {
    expect(
      decideQueuedFollowUpAction({
        phase: "running",
        liveSteerSupported: true,
        canDispatchNow: true,
      }),
    ).toBe("steer");
    expect(
      decideQueuedFollowUpAction({
        phase: "ready",
        liveSteerSupported: true,
        canDispatchNow: true,
      }),
    ).toBe("send");
    expect(
      decideQueuedFollowUpAction({
        phase: "running",
        liveSteerSupported: false,
        canDispatchNow: true,
      }),
    ).toBe("interrupt");
    expect(
      decideQueuedFollowUpAction({
        phase: "running",
        liveSteerSupported: false,
        canDispatchNow: false,
      }),
    ).toBe("wait");
    expect(
      decideQueuedFollowUpAction({
        phase: "ready",
        liveSteerSupported: true,
        canDispatchNow: false,
      }),
    ).toBe("wait");
  });

  it("labels queued item actions by provider capability and phase", () => {
    expect(queuedFollowUpActionLabel({ phase: "running", liveSteerSupported: true })).toBe("Send");
    expect(queuedFollowUpActionLabel({ phase: "running", liveSteerSupported: false })).toBe("Send");
    expect(queuedFollowUpActionLabel({ phase: "ready", liveSteerSupported: false })).toBe("Send");
    expect(queuedFollowUpActionTitle({ phase: "running", liveSteerSupported: false })).toContain(
      "as soon as the active turn can accept it",
    );
  });

  it("starts queued follow-ups from the visible idle state without consulting stale send flags", () => {
    expect(
      canStartQueuedFollowUpTurn({
        queueLength: 1,
        firstItemBlocked: false,
        isWorking: false,
        isConnecting: false,
        isEnvironmentUnavailable: false,
        isDispatchInFlight: false,
      }),
    ).toBe(true);
    expect(
      canStartQueuedFollowUpTurn({
        queueLength: 1,
        firstItemBlocked: false,
        isWorking: true,
        isConnecting: false,
        isEnvironmentUnavailable: false,
        isDispatchInFlight: false,
      }),
    ).toBe(false);
    expect(
      canStartQueuedFollowUpTurn({
        queueLength: 1,
        firstItemBlocked: false,
        isWorking: false,
        isConnecting: false,
        isEnvironmentUnavailable: false,
        isDispatchInFlight: true,
      }),
    ).toBe(false);
  });

  it("does not auto-start queued work across an explicit Stop barrier", () => {
    const idleQueue = {
      queueLength: 1,
      firstItemBlocked: false,
      isWorking: false,
      isConnecting: false,
      isEnvironmentUnavailable: false,
      isDispatchInFlight: false,
    };

    expect(
      canAutoStartQueuedFollowUpTurn({
        ...idleQueue,
        manualStopBarrierActive: true,
      }),
    ).toBe(false);
    expect(
      canAutoStartQueuedFollowUpTurn({
        ...idleQueue,
        manualStopBarrierActive: false,
      }),
    ).toBe(true);
  });

  it("selects a dispatchable queued follow-up from a background thread", () => {
    const queues: Record<string, TestQueuedFollowUp[]> = {
      active: [
        {
          id: "blocked-active",
          threadId: "active",
          blockedReason: "still running",
        },
      ],
      background: [
        {
          id: "ready-background",
          threadId: "background",
          blockedReason: null,
        },
      ],
    };

    const candidate = selectQueuedFollowUpDispatchCandidate<string, TestQueuedFollowUp>({
      queuesByThreadId: queues,
      preferredThreadId: "active",
      canStart: ({ item }) => item.blockedReason === null,
    });

    expect(candidate).toEqual({
      threadId: "background",
      item: queues.background?.[0],
      queueLength: 1,
    });
  });

  it("prefers the active thread queue when it can dispatch", () => {
    const queues: Record<string, TestQueuedFollowUp[]> = {
      background: [
        {
          id: "ready-background",
          threadId: "background",
          blockedReason: null,
        },
      ],
      active: [
        {
          id: "ready-active",
          threadId: "active",
          blockedReason: null,
        },
      ],
    };

    const candidate = selectQueuedFollowUpDispatchCandidate<string, TestQueuedFollowUp>({
      queuesByThreadId: queues,
      preferredThreadId: "active",
      canStart: ({ item }) => item.blockedReason === null,
    });

    expect(candidate?.threadId).toBe("active");
    expect(candidate?.item.id).toBe("ready-active");
  });

  it("detects when a queued turn start is reflected by thread state", () => {
    expect(
      hasQueuedFollowUpDispatchBeenObserved({
        messageId: "msg-queued",
        dispatchedAt: "2026-05-25T05:00:00.000Z",
        thread: {
          messages: [{ id: "msg-queued" }],
          latestTurn: null,
          session: null,
        },
      }),
    ).toBe(true);

    expect(
      hasQueuedFollowUpDispatchBeenObserved({
        messageId: "msg-queued",
        dispatchedAt: "2026-05-25T05:00:00.000Z",
        thread: {
          messages: [],
          latestTurn: { requestedAt: "2026-05-25T05:00:00.001Z" },
          session: null,
        },
      }),
    ).toBe(true);

    expect(
      hasQueuedFollowUpDispatchBeenObserved({
        messageId: "msg-queued",
        dispatchedAt: "2026-05-25T05:00:00.000Z",
        thread: {
          messages: [],
          latestTurn: { requestedAt: "2026-05-25T04:59:59.999Z" },
          session: { activeTurnId: null, updatedAt: "2026-05-25T05:00:01.000Z" },
        },
      }),
    ).toBe(false);
  });

  it("rekeys an orphaned draft queue onto the active server thread", () => {
    const queues: Record<string, TestQueuedFollowUp[]> = {
      "draft-thread": [
        {
          id: "queued-1",
          threadId: "draft-thread",
          blockedReason: "stale error",
          promptText: "next",
        },
      ],
    };

    const next = rekeyQueuedFollowUpsForActiveThread<string, TestQueuedFollowUp>({
      queuesByThreadId: queues,
      activeThreadId: "server-thread",
      previousActiveThreadId: "draft-thread",
      knownThreadIds: new Set(["server-thread"]),
    });

    expect(next["draft-thread"]).toBeUndefined();
    expect(next["server-thread"]).toEqual([
      {
        id: "queued-1",
        threadId: "server-thread",
        blockedReason: null,
        promptText: "next",
      },
    ]);
  });

  it("does not steal a queue from another known server thread", () => {
    const queues: Record<string, TestQueuedFollowUp[]> = {
      other: [
        {
          id: "queued-1",
          threadId: "other",
          blockedReason: null,
        },
      ],
    };

    const next = rekeyQueuedFollowUpsForActiveThread<string, TestQueuedFollowUp>({
      queuesByThreadId: queues,
      activeThreadId: "active",
      previousActiveThreadId: null,
      knownThreadIds: new Set(["active", "other"]),
    });

    expect(next).toBe(queues);
  });
});
