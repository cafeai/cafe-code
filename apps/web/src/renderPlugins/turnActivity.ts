import {
  isToolLifecycleItemType,
  type OrchestrationThreadActivity,
  type TurnId,
} from "@cafecode/contracts";
import { readProviderTaskOwnerPayload } from "@cafecode/shared/providerTaskOwnership";
import { readWorkLogOperationId } from "@cafecode/shared/providerWorkLog";
import { deriveForegroundTools } from "../components/chat/chatActivity";
import type { WorkLogEntry } from "../session-logic";

/**
 * Read only the current pane's retained activity window and already folded work
 * log. Running is supplied by the host after matching the session's active turn.
 * No item identity, tool argument or disclosed summary is returned to a theme.
 */
export function deriveTurnActivity(input: {
  readonly activities: readonly OrchestrationThreadActivity[];
  readonly workLogEntries: readonly WorkLogEntry[];
  readonly turnId: TurnId | null;
  readonly runtimeId: string | null | undefined;
  readonly running: boolean;
}) {
  const { turnId, running, runtimeId } = input;
  if (!running || !turnId) return { reasoning: false, tool: false };

  // Work log admission validates public summaries and folds terminal updates
  // by turn, provider and item. A generic task progress row or a provider
  // without this public signal must never be treated as evidence of reasoning.
  const reasoning = input.workLogEntries.some(
    (entry) => entry.turnId === turnId && entry.publicSummary?.status === "inProgress",
  );

  // Use the same foreground lifecycle as the composer. Keep a replaced runtime's
  // events out of that fold, even when a new owner reuses a native item ID.
  const tools = input.activities.filter((activity) => {
    if (activity.turnId !== turnId || !activity.kind.startsWith("tool.")) return false;
    const payload = activity.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    // Older events lack an owner. When one is present, filter before folding
    // so a child completion cannot close a same-ID tool in the main chat.
    if ("taskOwner" in payload && readProviderTaskOwnerPayload(payload)?.type !== "root")
      return false;
    return (
      !("nativeWorkRuntimeId" in payload) ||
      (typeof runtimeId === "string" &&
        runtimeId.length > 0 &&
        payload.nativeWorkRuntimeId === runtimeId)
    );
  });
  const tool = deriveForegroundTools(tools, turnId, running).some(({ kind, payload }) => {
    if (kind !== "tool.started" && kind !== "tool.updated") return false;
    // Rest and compaction use the tool lifecycle as transport. Neither is a
    // tool invocation. Detached Gemini tasks have their own background owner.
    const { itemId, itemType, status, geminiDetachedToolVersion } = payload as Record<
      string,
      unknown
    >;
    return (
      readWorkLogOperationId(itemId) !== undefined &&
      typeof itemType === "string" &&
      isToolLifecycleItemType(itemType) &&
      itemType !== "sleep" &&
      itemType !== "context_compaction" &&
      geminiDetachedToolVersion === undefined &&
      (status === undefined || status === "inProgress")
    );
  });
  return { reasoning, tool };
}
