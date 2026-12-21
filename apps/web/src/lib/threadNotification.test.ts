import { describe, expect, it, vi } from "vitest";
import { ThreadId, TurnId, type EnvironmentApi } from "@cafecode/contracts";
import { shouldNotifyScheduledTurn } from "./scheduledNotification";
import {
  getThreadNotificationKind,
  isThreadNotificationPending,
  type ThreadNotificationState,
} from "./threadNotification";

const idle: ThreadNotificationState = {
  running: false,
  turnId: null,
  userInputPending: false,
};
const running = { ...idle, running: true };
const question = { ...running, userInputPending: true };

describe("thread notification admission", () => {
  it.each([false, true])(
    "keeps input independent of completion opt-in (%s)",
    (notificationsEnabled) => {
      expect(
        getThreadNotificationKind(running, question, {
          notificationsEnabled,
          userInputNotificationsEnabled: true,
        }),
      ).toBe("user-input");
      expect(
        getThreadNotificationKind(running, question, {
          notificationsEnabled,
          userInputNotificationsEnabled: false,
        }),
      ).toBeNull();
    },
  );

  it("announces only new questions, rearming after the previous prompt resolves", () => {
    const preferences = { notificationsEnabled: false, userInputNotificationsEnabled: true };
    expect(getThreadNotificationKind(undefined, question, preferences)).toBeNull();
    expect(getThreadNotificationKind(question, { ...question }, preferences)).toBeNull();
    expect(getThreadNotificationKind(question, running, preferences)).toBeNull();
    expect(getThreadNotificationKind(running, question, preferences)).toBe("user-input");
    expect(getThreadNotificationKind(running, idle, preferences)).toBeNull();
  });

  it("keeps questions distinct from completion and retires obsolete candidates", () => {
    const preferences = { notificationsEnabled: true, userInputNotificationsEnabled: false };
    expect(getThreadNotificationKind(running, idle, preferences)).toBe("completion");
    expect(
      getThreadNotificationKind(running, { ...question, running: false }, preferences),
    ).toBeNull();
    expect(isThreadNotificationPending("user-input", question)).toBe(true);
    expect(isThreadNotificationPending("user-input", running)).toBe(false);
    expect(isThreadNotificationPending("completion", running)).toBe(false);
    expect(isThreadNotificationPending("completion", { ...question, running: false })).toBe(false);
    expect(isThreadNotificationPending("completion", idle)).toBe(true);
  });

  it("recognizes a new turn's question even when no intermediate cleared snapshot was observed", () => {
    const preferences = { notificationsEnabled: false, userInputNotificationsEnabled: true };
    expect(
      getThreadNotificationKind(
        { ...question, turnId: TurnId.make("turn-one") },
        { ...question, turnId: TurnId.make("turn-two") },
        preferences,
      ),
    ).toBe("user-input");
  });

  it("suppresses completion notifications when a prompt is queued, while still delivering input requests", () => {
    const preferences = { notificationsEnabled: true, userInputNotificationsEnabled: true };
    const queuedIdle: ThreadNotificationState = { ...idle, hasQueuedFollowUp: true };
    const queuedQuestion: ThreadNotificationState = { ...question, hasQueuedFollowUp: true };

    expect(getThreadNotificationKind(running, queuedIdle, preferences)).toBeNull();
    expect(isThreadNotificationPending("completion", queuedIdle)).toBe(false);
    expect(getThreadNotificationKind(running, queuedQuestion, preferences)).toBe("user-input");
    expect(isThreadNotificationPending("user-input", queuedQuestion)).toBe(true);
  });
});

describe("scheduled completion notifications", () => {
  const threadId = ThreadId.make("scheduled-chat");
  const turnId = TurnId.make("exact-completed-turn");

  it("uses the exact thread and completed turn for durable notification policy", async () => {
    const notification = vi.fn().mockResolvedValue({ notify: false });
    const api = { scheduledFollowups: { notification } } as unknown as EnvironmentApi;
    expect(await shouldNotifyScheduledTurn(api, threadId, turnId)).toBe(false);
    expect(notification).toHaveBeenCalledExactlyOnceWith({ threadId, turnId });
    notification.mockResolvedValue({ notify: true });
    expect(await shouldNotifyScheduledTurn(api, threadId, turnId)).toBe(true);
  });

  it("suppresses inconclusive policy reads without replay or notification spam", async () => {
    const notification = vi.fn().mockRejectedValue(new Error("disconnected"));
    const api = { scheduledFollowups: { notification } } as unknown as EnvironmentApi;
    expect(await shouldNotifyScheduledTurn(api, threadId, turnId)).toBe(false);
    expect(notification).toHaveBeenCalledTimes(1);
    expect(await shouldNotifyScheduledTurn(undefined, threadId, turnId)).toBe(false);
  });

  it("preserves legacy backends without the scheduling capability", async () => {
    expect(await shouldNotifyScheduledTurn({} as EnvironmentApi, threadId, turnId)).toBe(true);
  });
});
