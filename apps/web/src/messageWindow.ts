import type { MessageId } from "@cafecode/contracts";
import type { ChatMessage } from "./types";

export const MAX_THREAD_MESSAGES = 2_000;

/**
 * A stream changes one already-ordered row many times. Keep a single immutable
 * override, never a chain of prior windows or a mutable cursor into a snapshot.
 * A new id, different writer, terminal event or structural edit folds it back
 * into the ordered array. Background streams need no materialized array at all.
 */
export interface MessageWindow {
  readonly positions: ReadonlyMap<MessageId, number>;
  readonly base: ChatMessage[];
  readonly live: ChatMessage | null;
}

const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_POSITIONS: ReadonlyMap<MessageId, number> = new Map();
const EMPTY_MESSAGE_WINDOW: MessageWindow = {
  positions: EMPTY_POSITIONS,
  base: EMPTY_MESSAGES,
  live: null,
};

export function createMessageWindow(messages: ChatMessage[]): MessageWindow {
  if (messages.length === 0) return EMPTY_MESSAGE_WINDOW;
  const positions = new Map<MessageId, number>();
  for (const [index, message] of messages.entries()) positions.set(message.id, index);
  return { positions, base: messages, live: null };
}

const materialized = new WeakMap<MessageWindow, ChatMessage[]>();

/** Every consumer of the canonical transcript sees the current bytes, even
 * before a final message, a duplicate, a revert or a session close. */
export function windowMessages(window: MessageWindow): ChatMessage[] {
  if (!window.live) return window.base;
  const cached = materialized.get(window);
  if (cached) return cached;
  const result = window.base.with(window.positions.get(window.live.id)!, window.live);
  materialized.set(window, result);
  return result;
}

export function windowMessageById(window: MessageWindow | undefined, id: MessageId) {
  if (!window) return undefined;
  if (window.live?.id === id) return window.live;
  const position = window.positions.get(id);
  return position === undefined ? undefined : window.base[position];
}

function mergeThreadMessage(previous: ChatMessage, incoming: ChatMessage): ChatMessage {
  const next: ChatMessage = {
    ...previous,
    text: incoming.streaming
      ? `${previous.text}${incoming.text}`
      : incoming.text.length > 0
        ? incoming.text
        : previous.text,
    streaming: incoming.streaming,
    ...(incoming.turnId !== undefined ? { turnId: incoming.turnId } : {}),
    ...(incoming.attachments !== undefined ? { attachments: incoming.attachments } : {}),
  };

  if (incoming.streaming) {
    if (previous.completedAt !== undefined) {
      next.completedAt = previous.completedAt;
    } else {
      delete next.completedAt;
    }
    return next;
  }

  if (incoming.completedAt !== undefined) {
    next.completedAt = incoming.completedAt;
  }
  return next;
}

export function upsertWindowMessage(
  window: MessageWindow | undefined,
  incoming: ChatMessage,
): MessageWindow {
  const previous = windowMessageById(window, incoming.id);
  if (!window || !previous) {
    const ordered = window ? windowMessages(window) : [];
    const start = Math.max(0, ordered.length + 1 - MAX_THREAD_MESSAGES);
    const next = ordered.slice(start);
    next.push(incoming);
    return createMessageWindow(next);
  }
  const message = mergeThreadMessage(previous, incoming);
  const { positions } = window;
  // Only ordinary appends can share layout. In particular, an empty terminal
  // marker still closes streaming and a non-empty completion replaces text.
  if (
    previous.streaming &&
    incoming.streaming &&
    previous.role === "assistant" &&
    incoming.role === "assistant" &&
    message.turnId === previous.turnId &&
    message.attachments === previous.attachments
  ) {
    const base =
      window.live && window.live.id !== incoming.id ? windowMessages(window) : window.base;
    return { positions, base, live: message };
  }
  return replaceWindowMessage(window, message);
}

/** The caller has checked membership (including for a durable repair). */
export function replaceWindowMessage(window: MessageWindow, message: ChatMessage): MessageWindow {
  const { positions } = window;
  const base = window.live?.id === message.id ? window.base : windowMessages(window);
  return {
    positions,
    base: base.with(positions.get(message.id)!, message),
    live: null,
  };
}
