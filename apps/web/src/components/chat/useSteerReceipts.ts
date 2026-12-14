import type { MessageId, OrchestrationThreadActivity, ThreadId } from "@cafecode/contracts";
import { GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND } from "@cafecode/shared/providerWorkLog";
import { useCallback, useEffect, useMemo } from "react";
import { useChatPaneSharedState } from "../../chatPaneContext";
import { settleGeminiMessageReceipt, type SteerMessageReceipt } from "../ChatView.logic";

// One small window shared across panes in an environment, never a transcript
// cache. There are no prompts, attachments, private provider payloads or
// replay handles here. The durable work log remains the historical record.
const MAX_RECENT_STEER_RECEIPTS = 64;

export function useSteerReceipts(
  runtimeKey: string,
  threadId: ThreadId | null,
  activities: readonly OrchestrationThreadActivity[],
) {
  const [recent, setRecent] = useChatPaneSharedState<readonly SteerMessageReceipt[]>(
    `${runtimeKey}steer-receipts`,
    () => [],
  );
  const update = useCallback(
    (owner: ThreadId, id: MessageId, receipt: SteerMessageReceipt | null) => {
      setRecent((current) => {
        const remaining = current.filter(
          (item) => item.threadId !== owner || item.messageId !== id,
        );
        if (!receipt) return remaining.length === current.length ? current : remaining;
        return [...remaining, receipt].slice(-MAX_RECENT_STEER_RECEIPTS);
      });
    },
    [setRecent],
  );

  const byMessage = useMemo(() => {
    const items = new Map<MessageId, SteerMessageReceipt>();
    for (const receipt of recent) {
      if (receipt.threadId === threadId) items.set(receipt.messageId, receipt);
    }
    return items;
  }, [recent, threadId]);

  // ACP can report a cancellation or an uncertain result well after handoff.
  // Observe the existing active chat snapshot only. A replacement attempt
  // retires the old entry synchronously, even with a reused message ID.
  useEffect(() => {
    if (!recent.some((item) => item.threadId === threadId && item.geminiWitness)) return;
    const settlements = activities.filter(
      (activity) => activity.kind === GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND,
    );
    if (!settlements.length) return;
    setRecent((current) => {
      let changed = false;
      const updated = current.map((item) => {
        if (item.threadId !== threadId || !item.geminiWitness) return item;
        for (const settlement of settlements) {
          const result = settleGeminiMessageReceipt(item, settlement);
          if (result !== item) {
            changed = true;
            return result;
          }
        }
        return item;
      });
      return changed ? updated : current;
    });
  }, [activities, recent, setRecent, threadId]);
  return { byMessage, update };
}
