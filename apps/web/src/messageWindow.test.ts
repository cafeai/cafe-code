import { MessageId, TurnId } from "@cafecode/contracts";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "./types";
import {
  createMessageWindow,
  MAX_THREAD_MESSAGES,
  replaceWindowMessage,
  upsertWindowMessage,
  windowMessageById,
  windowMessages,
} from "./messageWindow";

function assistant(id: string, text: string): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "assistant",
    turnId: TurnId.make("turn"),
    text,
    streaming: true,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("streaming message window", () => {
  it("shares ordering and history across appends without changing old snapshots", () => {
    const a = assistant("one", "start");
    const b = assistant("two", "second");
    const initial = createMessageWindow([a, b]);
    const first = upsertWindowMessage(initial, assistant("one", " a"));
    const second = upsertWindowMessage(first, assistant("one", " b"));
    expect(second.base).toBe(initial.base);
    expect(second.positions).toBe(initial.positions);
    expect(windowMessages(second)).toBe(windowMessages(second));
    expect(windowMessageById(second, a.id)).toBe(windowMessages(second)[0]);
    expect(windowMessages(second)[0]?.text).toBe("start a b");
    expect(windowMessages(first)[0]?.text).toBe("start a");
    expect(windowMessages(initial)[0]?.text).toBe("start");
    expect(windowMessages(second)[1]).toBe(b);

    const switched = upsertWindowMessage(second, assistant("two", "!"));
    expect(switched.base).toBe(windowMessages(second));
    const repaired = replaceWindowMessage(switched, { ...a, text: "corrected", streaming: false });
    expect(windowMessages(repaired).map((m) => m.text)).toEqual(["corrected", "second!"]);
    const closed = upsertWindowMessage(repaired, { ...b, text: "", streaming: false });
    expect(closed.live).toBeNull();
    expect(windowMessageById(closed, b.id)).toMatchObject({ text: "second!", streaming: false });
    const replacement = upsertWindowMessage(switched, { ...b, text: "final", streaming: false });
    expect(windowMessageById(replacement, b.id)?.text).toBe("final");
  });

  it("invalidates layout for membership, attachments and changes of turn", () => {
    const a = assistant("one", "start");
    const initial = createMessageWindow([a]);
    for (const incoming of [
      assistant("new", ""),
      { ...a, turnId: TurnId.make("other") },
      { ...a, attachments: [] },
    ]) {
      const next = upsertWindowMessage(initial, incoming);
      expect(next.base).not.toBe(initial.base);
      expect(next.live).toBeNull();
    }
  });

  it("evicts the oldest id at capacity and folds the live value into the correct new index", () => {
    const messages = Array.from({ length: MAX_THREAD_MESSAGES }, (_, i) =>
      assistant(String(i), "x"),
    );
    const first = createMessageWindow(messages);
    const continued = upsertWindowMessage(first, assistant("1", "y"));
    const rotated = upsertWindowMessage(continued, assistant("new", "z"));
    expect(rotated.positions.size).toBe(MAX_THREAD_MESSAGES);
    expect(windowMessageById(rotated, messages[0]!.id)).toBeUndefined();
    expect(windowMessages(rotated)[0]?.text).toBe("xy");
    expect(windowMessages(rotated).at(-1)?.text).toBe("z");
  });

  it("shares a canonical immutable window across empty snapshots without breaking later upserts", () => {
    const first = createMessageWindow([]);
    const second = createMessageWindow([]);
    expect(second).toBe(first);
    expect(windowMessages(second)).toBe(windowMessages(first));

    const populated = upsertWindowMessage(first, assistant("one", "hello"));
    expect(windowMessages(first)).toEqual([]);
    expect(windowMessages(populated).map((m) => m.text)).toEqual(["hello"]);
  });
});
