import { uiText } from "@cafecode/shared/i18n";
import type {
  OrchestrationLiveWork,
  OrchestrationThreadActivity,
  TurnId,
} from "@cafecode/contracts";
import { deriveLiveWorkObservations, isLiveWorkRuntimeCurrent } from "@cafecode/shared/liveWork";
import type { SubagentRuntimeContext } from "../../subagent-activity";

export interface ChatActivityPresentation {
  label: string;
  attention: boolean;
  taskCount: number;
  agentCount: number;
  canInspect: boolean;
}

export function deriveForegroundTools(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  turnId: TurnId | null,
  running: boolean,
) {
  if (!running || !turnId) return [];
  const heads = new Map<string, OrchestrationThreadActivity>();
  for (const activity of activities
    .filter((entry) => entry.turnId === turnId)
    .toSorted((a, b) =>
      a.sequence !== undefined && b.sequence !== undefined && a.sequence !== b.sequence
        ? a.sequence - b.sequence
        : a.createdAt.localeCompare(b.createdAt) || String(a.id).localeCompare(String(b.id)),
    )) {
    if (!activity.kind.startsWith("tool.")) continue;
    const payload = activity.payload as Record<string, unknown> | null;
    if (!payload || typeof payload.itemId !== "string") continue;
    heads.delete(payload.itemId);
    if (
      activity.kind.endsWith(".completed") ||
      ["completed", "failed", "error", "cancelled"].includes(String(payload.status))
    )
      continue;
    if (payload.detail === "Continuing in the background") continue;
    heads.set(payload.itemId, activity);
  }
  return [...heads.values()];
}

export function deriveChatActivityPresentation(input: {
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  runtimeSession: SubagentRuntimeContext | null;
  liveWork?: OrchestrationLiveWork | undefined;
  turnId: TurnId | null;
  running: boolean;
  preparing: boolean;
  connecting: boolean;
  streaming: boolean;
  approvalCount: number;
  questionCount: number;
}): ChatActivityPresentation | null {
  const live = deriveLiveWorkObservations(input.activities, input.runtimeSession);
  const foreground = deriveForegroundTools(input.activities, input.turnId, input.running);
  const summary = isLiveWorkRuntimeCurrent(input.liveWork?.runtimeId, input.runtimeSession)
    ? input.liveWork
    : undefined;
  const agentCount =
    summary?.agentCount ?? live.filter(({ observation }) => observation.agent).length;
  const taskCount =
    summary?.taskCount ?? live.filter(({ observation }) => !observation.agent).length;
  const canInspect = taskCount + agentCount + foreground.length > 0;
  const base = { attention: false, taskCount, agentCount, canInspect };
  if (input.approvalCount)
    return { ...base, label: uiText("Waiting for approval"), attention: true, canInspect: false };
  if (input.questionCount)
    return {
      ...base,
      label: uiText("Waiting for your answer"),
      attention: true,
      canInspect: false,
    };
  if (input.connecting) return { ...base, label: uiText("Connecting…"), canInspect: false };
  if (input.preparing) return { ...base, label: uiText("Preparing workspace…"), canInspect: false };
  const latestItemType = (foreground.at(-1)?.payload as Record<string, unknown> | undefined)
    ?.itemType;
  // A native rest can begin while an earlier text item still appears to be
  // streaming. The latest exact foreground item owns the resting status.
  if (latestItemType === "sleep") return { ...base, label: uiText("Resting…") };
  if (input.running && input.streaming) return { ...base, label: uiText("Working…") };
  if (input.running && foreground.length) {
    return {
      ...base,
      label:
        latestItemType === "command_execution"
          ? uiText("Running command…")
          : latestItemType === "context_compaction"
            ? uiText("Compacting context…")
            : uiText("Waiting for a tool…"),
    };
  }
  if (input.running && agentCount)
    return {
      ...base,
      label: uiText("Waiting for {count, plural, one {# agent} other {# agents}}…", {
        count: agentCount,
      }),
    };
  if (input.running && taskCount)
    return {
      ...base,
      label: uiText(
        "Waiting for {count, plural, one {# background task} other {# background tasks}}…",
        { count: taskCount },
      ),
    };
  if (input.running) return { ...base, label: uiText("Working…") };
  if (agentCount || taskCount) {
    return {
      ...base,
      label: uiText(
        "Background work running{tasks, plural, =0 {} one { · # task} other { · # tasks}}{agents, plural, =0 {} one { · # agent} other { · # agents}}",
        { tasks: taskCount, agents: agentCount },
      ),
    };
  }
  return null;
}
