import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  EnvironmentId,
  OrchestrationThreadActivity,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { VisualizationListResult } from "@cafecode/contracts/visualizationApi";
import * as Schema from "effect/Schema";
import {
  observeVisualizationOwner,
  useCanReadVisualizationHistory,
  useVisualizationTransportRevision,
} from "./visualizationOwner";
import {
  createVisualizationHistoryController,
  type VisualizationHistoryState,
  type VisualizationHistoryViewport,
} from "./visualizationHistoryController";

const decodeList = Schema.decodeUnknownSync(VisualizationListResult);
const EMPTY: VisualizationHistoryState = { entries: [], loading: false };

// Native chart and App completions arrive as tool results, or as redacted
// task updates for children. The bounded activity tail is only a live hint.
// Opening a chat still discovers durable history, including copied charts.
function mayPublishVisualization({ kind, payload }: OrchestrationThreadActivity) {
  if (!payload || typeof payload !== "object") return false;
  if (kind === "task.progress" || kind === "task.completed") return "subagent" in payload;
  return (
    kind === "tool.completed" &&
    "itemType" in payload &&
    (payload.itemType === "mcp_tool_call" || payload.itemType === "dynamic_tool_call")
  );
}

/** Compact metadata follows actual list visibility; chart execution stays separately admitted. */
export function useThreadVisualizations({
  environmentId,
  threadId,
  foreground,
  activities,
  completedTurnId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  foreground: boolean;
  activities: readonly OrchestrationThreadActivity[];
  completedTurnId: TurnId | null;
}) {
  const scope = JSON.stringify([environmentId, threadId, foreground]);
  const transportRevision = useVisualizationTransportRevision(environmentId);
  const canReadHistory = useCanReadVisualizationHistory(environmentId);
  const readable = foreground && threadId !== null && canReadHistory;
  const publication = useMemo(() => activities.findLast(mayPublishVisualization)?.id, [activities]);
  const previousRevision = useRef({ scope, publication, completedTurnId });
  const committed = useRef(scope);
  const reader = useRef<ReturnType<typeof createVisualizationHistoryController> | null>(null);
  const viewport = useRef<{ scope: string; value: VisualizationHistoryViewport } | null>(null);
  const [state, setState] = useState<{ scope: string; value: VisualizationHistoryState }>({
    scope,
    value: EMPTY,
  });
  useLayoutEffect(() => {
    committed.current = scope;
    return () => {
      committed.current = "";
    };
  }, [scope]);
  useEffect(() => {
    if (!readable || !threadId || !transportRevision) return;
    let stopped = false;
    let scopedReader: ReturnType<typeof createVisualizationHistoryController> | undefined;
    const owner = observeVisualizationOwner(environmentId, () => {
      stopped = true;
      scopedReader?.close();
      setState({ scope, value: EMPTY });
    });
    const api = owner.api?.visualizations;
    if (!api) {
      owner.dispose();
      return;
    }
    scopedReader = createVisualizationHistoryController({
      threadId,
      current: () => !stopped && committed.current === scope && owner.current(),
      list: async (input) => decodeList(await api.list(input)),
      publish: (value) => setState({ scope, value }),
    });
    reader.current = scopedReader;
    scopedReader.invalidate();
    if (viewport.current?.scope === scope) scopedReader.observeViewport(viewport.current.value);
    return () => {
      stopped = true;
      scopedReader.close();
      if (reader.current === scopedReader) reader.current = null;
      owner.dispose();
    };
  }, [environmentId, threadId, readable, scope, transportRevision]);
  useEffect(() => {
    const previous = previousRevision.current;
    previousRevision.current = { scope, publication, completedTurnId };
    // A final read covers late App capture and results outside the live tail.
    if (
      previous.scope === scope &&
      ((publication !== undefined && previous.publication !== publication) ||
        (completedTurnId !== null && previous.completedTurnId !== completedTurnId))
    )
      reader.current?.invalidate();
  }, [scope, publication, completedTurnId]);
  return {
    ...(state.scope === scope && readable ? state.value : EMPTY),
    observeViewport: useCallback(
      (value: VisualizationHistoryViewport) => {
        viewport.current = { scope, value };
        if (committed.current === scope) reader.current?.observeViewport(value);
      },
      [scope],
    ),
  };
}
