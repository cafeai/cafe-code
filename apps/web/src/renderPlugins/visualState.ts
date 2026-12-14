import type { OrchestrationLatestTurnState } from "@cafecode/contracts";
import type { VisualSignal } from "@cafecode/shared/renderPlugins";

// Encode a set, not a priority list. Waiting for approval does not necessarily
// end an outstanding tool call, and a quota warning can coexist with either.
// The only values crossing into the DOM are allowlisted state names.
export function visualState(
  requested: ReadonlySet<VisualSignal>,
  input: {
    readonly approval: boolean;
    readonly question: boolean;
    readonly reasoning: boolean;
    readonly tool: boolean;
    readonly quotaWarning: boolean;
    readonly turnState: OrchestrationLatestTurnState | undefined;
    readonly settled: boolean;
    readonly busy: boolean;
    readonly backgroundWork: boolean;
    readonly hasError: boolean;
  },
): string | undefined {
  if (!requested.size) return undefined;
  // During a new dispatch the previous result can still be the latest stored
  // turn. Never present that old success or failure as the current outcome.
  const error = !input.busy && (input.hasError || input.turnState === "error");
  const completed =
    input.settled &&
    input.turnState === "completed" &&
    !input.busy &&
    !input.backgroundWork &&
    !input.approval &&
    !input.question &&
    !error;
  const flags: Record<VisualSignal, boolean> = {
    approval: input.approval,
    question: input.question,
    reasoning: input.reasoning,
    tool: input.tool,
    quotaWarning: input.quotaWarning,
    completed,
    error,
  };
  return [...requested].filter((signal) => flags[signal]).join(" ") || undefined;
}
