import type { OrchestrationEvent, ThreadId } from "@cafecode/contracts";

/**
 * Only the renderer projection is combined. The caller still computes side
 * effects and advances each subscription watermark from the original frame.
 * One busy background conversation should not split every foreground append.
 * Keep the final slot of each run so surviving sequence numbers stay ordered.
 */
export function coalesceOrchestrationUiEvents(
  events: ReadonlyArray<OrchestrationEvent>,
): OrchestrationEvent[] {
  if (events.length < 2) return [...events];

  const slots: (OrchestrationEvent | undefined)[] = [];
  const lastByThread = new Map<ThreadId, number>();
  for (const event of events) {
    if (
      event.type !== "thread.message-sent" ||
      !event.payload.streaming ||
      event.payload.role !== "assistant" ||
      event.aggregateKind !== "thread" ||
      event.aggregateId !== event.payload.threadId
    ) {
      // Completions, repairs, lifecycle events and controls are barriers even
      // during replay. Never let a final replacement swallow a prefix.
      lastByThread.clear();
      slots.push(event);
      continue;
    }

    const { threadId, messageId, turnId } = event.payload;
    const index = lastByThread.get(threadId);
    lastByThread.set(threadId, slots.length);
    const previous = index === undefined ? undefined : slots[index];
    if (
      index === undefined ||
      previous?.type !== "thread.message-sent" ||
      previous.payload.messageId !== messageId ||
      previous.payload.turnId !== turnId ||
      previous.sequence >= event.sequence ||
      previous.payload.updatedAt > event.payload.updatedAt
    ) {
      slots.push(event);
      continue;
    }

    slots[index] = undefined;
    slots.push({
      ...event,
      payload: {
        ...event.payload,
        // Empty attachment lists do not clear previously mapped attachments.
        attachments: event.payload.attachments?.length
          ? event.payload.attachments
          : previous.payload.attachments,
        createdAt: previous.payload.createdAt,
        text: previous.payload.text + event.payload.text,
      },
    });
  }
  return slots.filter((event) => event !== undefined);
}
