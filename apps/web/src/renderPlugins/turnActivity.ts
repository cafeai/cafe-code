import {
  isToolLifecycleItemType,
  type OrchestrationThreadActivity,
  type TurnId,
} from "@cafecode/contracts";
import { readProviderTaskOwnerPayload } from "@cafecode/shared/providerTaskOwnership";
import { readWorkLogOperationId } from "@cafecode/shared/providerWorkLog";
import { useEffect, useMemo, useRef, useState } from "react";
import { deriveForegroundTools } from "../components/chat/chatActivity";
import type { WorkLogEntry } from "../session-logic";

// Legacy rows lack provenance. Explicit child, unknown or retired owners cannot
// change the foreground state, even when they reuse the root's item ID.
function foregroundPayload(
  activity: OrchestrationThreadActivity,
  runtimeId: string | null | undefined,
) {
  const payload = activity.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if ("taskOwner" in payload && readProviderTaskOwnerPayload(payload)?.type !== "root") return null;
  if ("nativeWorkRuntimeId" in payload && (!runtimeId || payload.nativeWorkRuntimeId !== runtimeId))
    return null;
  return payload as Record<string, unknown>;
}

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
  if (!running || !turnId)
    return { reasoning: false, tool: false, resting: false, compacting: false };

  // Work log admission validates public summaries and folds terminal updates
  // by turn, provider and item. A generic task progress row or a provider
  // without this public signal must never be treated as evidence of reasoning.
  const reasoning = input.workLogEntries.some(
    (entry) => entry.turnId === turnId && entry.publicSummary?.status === "inProgress",
  );

  // Use the same foreground lifecycle as the composer. Keep a replaced runtime's
  // events out of that fold, even when a new owner reuses a native item ID.
  const tools = input.activities.filter(
    (activity) =>
      activity.turnId === turnId &&
      activity.kind.startsWith("tool.") &&
      foregroundPayload(activity, runtimeId) !== null,
  );
  let tool = false;
  let compacting = false;
  let resting = false;
  for (const { kind, payload } of deriveForegroundTools(tools, turnId, running)) {
    if (kind !== "tool.started" && kind !== "tool.updated") continue;
    // Rest and compaction use the tool lifecycle as transport. Neither is a
    // tool invocation. Detached Gemini tasks have their own background owner.
    const { itemId, itemType, status, geminiDetachedToolVersion } = payload as Record<
      string,
      unknown
    >;
    if (
      readWorkLogOperationId(itemId) === undefined ||
      typeof itemType !== "string" ||
      !isToolLifecycleItemType(itemType) ||
      geminiDetachedToolVersion !== undefined ||
      (status !== undefined && status !== "inProgress")
    )
      continue;
    if (itemType === "context_compaction") compacting = true;
    else if (itemType === "sleep") resting = true;
    else tool = true;
  }
  return { reasoning, tool, resting, compacting };
}

// Claude and some other providers only expose a completed boundary. React to
// a fresh transition once, without treating a history read as ongoing work.
// The previous observation contains neither the event payload nor the transcript.
interface BoundaryObservation {
  readonly pane: string;
  readonly turnId: TurnId | null;
  readonly runtimeId: string | null | undefined;
  readonly id: string | undefined;
  readonly createdAt: string | undefined;
}

export function compactionPulseMs(
  previous: BoundaryObservation | null,
  current: BoundaryObservation | null,
  now: number,
): number {
  if (
    !current?.id ||
    !current.createdAt ||
    !previous ||
    current.pane !== previous.pane ||
    current.turnId !== previous.turnId ||
    current.runtimeId !== previous.runtimeId ||
    current.id === previous.id
  )
    return 0;
  const age = now - Date.parse(current.createdAt);
  return age >= 0 && age < 2000 ? 2000 - age : 0;
}

// Manual and post-reply compactions can have no turn at all. Match only
// native lifecycle evidence while idle. A request, a failed operation or an
// old scoped turn must never start a new animation. Use the same short pulse
// for these unscoped observations, so a missing terminal cannot latch it on.
export function compactionBoundary(
  activities: readonly OrchestrationThreadActivity[],
  turnId: TurnId | null,
  runtimeId: string | null | undefined,
) {
  return activities.findLast((row) => {
    if (row.turnId !== turnId) return false;
    if (row.kind === "context-compaction")
      return foregroundPayload(row, runtimeId)?.state === "compacted";
    if (turnId !== null || (row.kind !== "tool.started" && row.kind !== "tool.completed"))
      return false;
    const payload = foregroundPayload(row, runtimeId);
    return (
      payload?.itemType === "context_compaction" &&
      readWorkLogOperationId(payload.itemId) !== undefined &&
      (payload.status === undefined ||
        payload.status === (row.kind === "tool.started" ? "inProgress" : "completed"))
    );
  });
}

export function useCompactionPulse(
  activities: readonly OrchestrationThreadActivity[],
  pane: string,
  turnId: TurnId | null | undefined,
  runtimeId: string | null | undefined,
): boolean {
  const boundary = useMemo(
    () => (turnId === undefined ? undefined : compactionBoundary(activities, turnId, runtimeId)),
    [activities, turnId, runtimeId],
  );
  // The projection can refresh objects without changing their identity. Do not
  // restart the animation or its expiry timer on unrelated provider deltas.
  const id = boundary?.id;
  const createdAt = boundary?.createdAt;
  const observation = useMemo(
    () => (turnId === undefined ? null : { pane, turnId, runtimeId, id, createdAt }),
    [pane, turnId, runtimeId, id, createdAt],
  );
  const previous = useRef<BoundaryObservation | null>(null);
  const [pulse, setPulse] = useState<BoundaryObservation | null>(null);
  useEffect(() => {
    const duration = compactionPulseMs(previous.current, observation, Date.now());
    previous.current = observation;
    if (!duration) return;
    setPulse(observation);
    const timer = window.setTimeout(() => setPulse(null), duration);
    return () => window.clearTimeout(timer);
  }, [observation]);
  // A new turn, owner or selection hides the old pulse before effect cleanup.
  return observation !== null && pulse === observation;
}
