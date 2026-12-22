import type { ThreadId } from "@cafecode/contracts";

export function serverThreadNotificationTag(environmentId: string, threadId: ThreadId): string {
  return `cafe-code-thread:${environmentId.length}:${environmentId}:${threadId}`;
}
