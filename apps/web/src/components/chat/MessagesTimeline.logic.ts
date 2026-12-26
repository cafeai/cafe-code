import * as Equal from "effect/Equal";
import { uiText } from "@cafecode/shared/i18n";
import type { ClaudeRefusalKey } from "@cafecode/shared/providerDiagnostic";
import {
  primaryClaudeSummaryKey,
  messageTimelineTurnId,
  type HistoricalWorkLogSummary,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { type ChatMessage, type ProposedPlan } from "../../types";
import {
  type MessageId,
  type TurnId,
  type WorkLogRangeSummary,
  type ProviderDriverKind,
} from "@cafecode/contracts";
import { isTerminalSubagentStatus, type SubagentRuntimeContext } from "../../subagent-activity";
import type { VisualizationTimelineEntry } from "@cafecode/contracts/visualizationApi";
import { repairAcpAssistantMarkdown } from "../../lib/acpAssistantMarkdown";

export const MAX_VISIBLE_WORK_LOG_ENTRIES = 6;

export interface TimelineDurationMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: string;
  completedAt?: string | undefined;
}

export type MessagesTimelineRow =
  | Extract<TimelineEntry, { kind: "subagent-limit-warning" }>
  | Extract<TimelineEntry, { kind: "provider-summary" }>
  | Extract<TimelineEntry, { kind: "question-resolution" }>
  | {
      kind: "visualization";
      id: string;
      createdAt: string;
      visualization: VisualizationTimelineEntry;
    }
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
      workSummary?: WorkLogRangeSummary;
      /** The public summary above this card, which its saved count includes. */
      summaryAbove?: true;
    }
  | {
      kind: "historical-work";
      id: string;
      createdAt: string;
      turnId: TurnId;
      summary: HistoricalWorkLogSummary;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: ChatMessage;
      displayMarkdown?: string;
      durationStart: string;
      completionSummary: string | null;
      showAssistantCopyButton: boolean;
      revertTurnCount?: number | undefined;
    }
  | {
      kind: "completion-divider";
      id: string;
      createdAt: string;
      completionSummary: string | null;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      /**
       * A delivered message whose provider turn ended in error. The failure
       * belongs to the response, so it renders after that turn's content
       * instead of marking the user's message as unsent.
       */
      kind: "response-failure";
      id: string;
      createdAt: string;
      turnId: TurnId;
      userMessageId: MessageId;
      provider: ProviderDriverKind | undefined;
      /** Null means a confirmed Claude block without a recognized public key. */
      claudeRefusalKey?: ClaudeRefusalKey | null;
    }
  | { kind: "working"; id: string; createdAt: string | null };

/** Replace the live row only after the work slots have been positioned.
 * Never patch a joined Markdown row, another turn, or a settled response.
 * All previous list snapshots must stay valid for the virtualizer.
 */
export function withStreamingMessage(
  rows: MessagesTimelineRow[],
  indices: ReadonlyMap<string, number>,
  message: ChatMessage | null | undefined,
): MessagesTimelineRow[] {
  if (!message?.streaming || message.role !== "assistant") return rows;
  const index = indices.get(message.id);
  if (index === undefined) return rows;
  const row = rows[index];
  if (
    row?.kind !== "message" ||
    row.message === message ||
    row.displayMarkdown !== undefined ||
    !row.message.streaming ||
    row.message.role !== message.role ||
    row.message.id !== message.id ||
    row.message.turnId !== message.turnId
  )
    return rows;
  return rows.with(index, { ...row, message });
}

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
}

type SubagentWorkEntry = WorkLogEntry & {
  readonly subagent: NonNullable<WorkLogEntry["subagent"]>;
};

function subagentWorkEntryKey(entry: SubagentWorkEntry): string {
  return JSON.stringify([entry.turnId ?? null, entry.subagent.id]);
}

function isSubagentWorkEntry(entry: WorkLogEntry): entry is SubagentWorkEntry {
  return entry.subagent !== undefined;
}

function subagentRevisionSequence(entry: SubagentWorkEntry): number | null {
  const match = /^sequence:(\d+):/.exec(entry.subagent.lifecycleRevision ?? "");
  if (!match?.[1]) return null;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? sequence : null;
}

function mergeOneSubagentWorkEntry(
  snapshot: SubagentWorkEntry,
  hydrated: SubagentWorkEntry,
  runtimeSession: SubagentRuntimeContext | null | undefined,
): SubagentWorkEntry {
  const runtimeId = runtimeSession?.subagentRuntimeId;
  if (typeof runtimeId === "string") {
    const snapshotCurrent = snapshot.subagent.runtimeId === runtimeId;
    const hydratedCurrent = hydrated.subagent.runtimeId === runtimeId;
    // A bounded page may contain only an old process's delayed completion.
    // Do not let it defeat a current-generation observation in the complete
    // snapshot, or let the reverse merge suppress fresh native confirmation.
    if (snapshotCurrent !== hydratedCurrent) return snapshotCurrent ? snapshot : hydrated;
  }
  const snapshotSequence = subagentRevisionSequence(snapshot);
  const hydratedSequence = subagentRevisionSequence(hydrated);
  const snapshotUpdatedAt = snapshot.subagent.updatedAt ?? snapshot.createdAt;
  const hydratedUpdatedAt = hydrated.subagent.updatedAt ?? hydrated.createdAt;
  let hydratedIsNewer =
    snapshotSequence !== null && hydratedSequence !== null && snapshotSequence !== hydratedSequence
      ? hydratedSequence > snapshotSequence
      : hydratedUpdatedAt.localeCompare(snapshotUpdatedAt) > 0;
  // Session evidence can change without another lifecycle event. For the same
  // exact edge, prefer the freshly derived liveness overlay rather than a
  // retained detail selection's old Working/unknown presentation. This never
  // promotes stale progress over a terminal lifecycle edge.
  const snapshotRevision = snapshot.subagent.lifecycleRevision?.replace(/:unverified$/u, "");
  const hydratedRevision = hydrated.subagent.lifecycleRevision?.replace(/:unverified$/u, "");
  if (
    snapshotRevision !== undefined &&
    snapshotRevision === hydratedRevision &&
    (snapshot.subagent.status === "unknown" || hydrated.subagent.status === "unknown")
  ) {
    hydratedIsNewer = true;
  }
  if (
    hydratedIsNewer &&
    isTerminalSubagentStatus(snapshot.subagent.status) &&
    !isTerminalSubagentStatus(hydrated.subagent.status)
  ) {
    // An independently paged, delayed progress edge must not resurrect a
    // terminal snapshot. A progress-only page uses its first observation as
    // its display start time, so that clock cannot establish a new incarnation.
    const start = hydrated.subagent.observedStart;
    hydratedIsNewer =
      start !== undefined &&
      (snapshotSequence !== null
        ? start.sequence !== undefined && start.sequence > snapshotSequence
        : start.sequence !== undefined ||
          (snapshot.subagent.completedAt !== undefined &&
            start.createdAt > snapshot.subagent.completedAt));
  }
  const older = hydratedIsNewer ? snapshot : hydrated;
  const newer = hydratedIsNewer ? hydrated : snapshot;
  // A status-only record supplies its own presentation and has no history route.
  // A separately loaded row from another source cannot fill in that identity.
  if (older.subagent.source !== newer.subagent.source) return newer;
  // Lifecycle authority is never a fill-in field. A reopened/current row may
  // intentionally lack the former completion time or legacy runtime evidence.
  const {
    completedAt: _oldCompletedAt,
    runtimeId: _oldRuntimeId,
    ...olderPresentation
  } = older.subagent;

  // A bounded historical page can begin at progress/completion and therefore
  // omit the richer spawn descriptor. Merge optional fields from the older
  // entry while allowing only the newer lifecycle edge to own status/timing.
  return {
    ...older,
    ...newer,
    subagent: {
      ...olderPresentation,
      ...newer.subagent,
    },
  };
}

/**
 * Merge a complete snapshot roster with any independently paged lifecycle
 * rows. Paging the command log must never make a worker disappear merely
 * because its spawn edge was outside the current raw activity page.
 */
export function mergeHistoricalSubagentEntries(
  snapshotEntries: ReadonlyArray<WorkLogEntry>,
  hydratedEntries: ReadonlyArray<WorkLogEntry>,
  runtimeSession?: SubagentRuntimeContext | null,
): SubagentWorkEntry[] {
  const orderedKeys: string[] = [];
  const byKey = new Map<string, SubagentWorkEntry>();
  const add = (entry: WorkLogEntry) => {
    if (!isSubagentWorkEntry(entry)) return;
    const key = subagentWorkEntryKey(entry);
    const current = byKey.get(key);
    if (!current) orderedKeys.push(key);
    byKey.set(key, current ? mergeOneSubagentWorkEntry(current, entry, runtimeSession) : entry);
  };

  for (const entry of snapshotEntries) add(entry);
  for (const entry of hydratedEntries) add(entry);
  return orderedKeys.flatMap((key) => {
    const entry = byKey.get(key);
    return entry ? [entry] : [];
  });
}

export function computeMessageDurationStart(
  messages: ReadonlyArray<TimelineDurationMessage>,
): Map<string, string> {
  const result = new Map<string, string>();
  let lastBoundary: string | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      lastBoundary = message.createdAt;
    }
    result.set(message.id, lastBoundary ?? message.createdAt);
    if (message.role === "assistant" && message.completedAt) {
      lastBoundary = message.completedAt;
    }
  }

  return result;
}

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
}: {
  text: string | null;
  showCopyButton: boolean;
}) {
  const hasText = text !== null && text.trim().length > 0;
  return {
    text: hasText ? text : null,
    visible: showCopyButton && hasText,
  };
}

export interface HistoricalWorkLogDisplayStateInput {
  readonly snapshotEntryCount: number;
  readonly previewEntryCount: number;
  readonly visibleEntryCount: number;
  readonly loadedRawActivityCount: number;
  readonly rawTotalCount: number | null;
  readonly loadedOffset: number | null;
}

export interface HistoricalWorkLogDisplayState {
  readonly countLabel: string;
  readonly displayCount: number;
  readonly countIsLowerBound: boolean;
}

export type EarlierWorkLogPresenceFilters = Pick<
  HistoricalWorkLogSummary,
  "excludeActivityIds" | "excludeOperations" | "excludeTurnStartAck"
>;

/** Removing exclusions widens a growing earlier range, preserving positive proof. */
export function preservesEarlierWorkLogPresence(
  previous: EarlierWorkLogPresenceFilters,
  current: EarlierWorkLogPresenceFilters,
): boolean {
  if (current.excludeTurnStartAck && !previous.excludeTurnStartAck) return false;
  const ids = new Set(previous.excludeActivityIds ?? []);
  if (current.excludeActivityIds?.some((id) => !ids.has(id))) return false;
  const operations = new Set(
    previous.excludeOperations?.map(({ kind, id }) => JSON.stringify([kind, id])),
  );
  return !current.excludeOperations?.some(
    ({ kind, id }) => !operations.has(JSON.stringify([kind, id])),
  );
}

export function filterHistoricalWorkLogSummariesByPresence(input: {
  summaries: ReadonlyMap<TurnId, HistoricalWorkLogSummary>;
  presenceByTurnId: ReadonlyMap<TurnId, boolean | undefined>;
}): ReadonlyMap<TurnId, HistoricalWorkLogSummary> {
  const visible = new Map<TurnId, HistoricalWorkLogSummary>();
  for (const [turnId, summary] of input.summaries) {
    // Recent snapshot activity is already authoritative and avoids an RPC.
    // Older rows remain outside the virtualized list until the bounded server
    // presence query proves that expanding them can display something.
    if (
      summary.snapshotEntryCount > 0 ||
      summary.previewEntries.length > 0 ||
      (summary.subagentEntries?.length ?? 0) > 0 ||
      input.presenceByTurnId.get(turnId) === true
    ) {
      visible.set(turnId, summary);
    }
  }
  return visible;
}

export function findHistoricalWorkLogPresenceCandidates(input: {
  summaries: ReadonlyMap<TurnId, HistoricalWorkLogSummary>;
  presenceByTurnId: ReadonlyMap<TurnId, boolean | undefined>;
}): TurnId[] {
  const candidates: TurnId[] = [];
  for (const [turnId, summary] of input.summaries) {
    if (
      summary.snapshotEntryCount === 0 &&
      summary.previewEntries.length === 0 &&
      (summary.subagentEntries?.length ?? 0) === 0 &&
      !input.presenceByTurnId.has(turnId)
    ) {
      candidates.push(turnId);
    }
  }
  return candidates;
}

export function deriveHistoricalWorkLogDisplayState(
  input: HistoricalWorkLogDisplayStateInput,
): HistoricalWorkLogDisplayState {
  const hasLoadedRawRows = input.loadedOffset !== null || input.loadedRawActivityCount > 0;
  const loadedAllRawRows =
    input.rawTotalCount !== null &&
    input.loadedOffset === 0 &&
    input.loadedRawActivityCount >= input.rawTotalCount;
  const displayCount = hasLoadedRawRows ? input.visibleEntryCount : input.snapshotEntryCount;
  const countIsLowerBound = loadedAllRawRows
    ? false
    : input.loadedOffset !== null
      ? input.loadedOffset > 0
      : input.rawTotalCount !== null
        ? input.rawTotalCount > input.previewEntryCount
        : input.snapshotEntryCount > 0;
  const countLabel =
    displayCount > 0
      ? uiText(" ({count}{lowerBound, select, yes {+} other {}})", {
          count: displayCount,
          lowerBound: countIsLowerBound ? "yes" : "no",
        })
      : "";

  return {
    countLabel,
    displayCount,
    countIsLowerBound,
  };
}

export function deriveMessagesTimelineRows(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  completionDividerAfterEntryId: string | null;
  completionSummary?: string | null;
  isWorking: boolean;
  showWorkingIndicator?: boolean | undefined;
  activeTurnStartedAt: string | null;
  revertTurnCountByUserMessageId: ReadonlyMap<MessageId, number>;
  historicalWorkLogSummariesByTurnId?: ReadonlyMap<TurnId, HistoricalWorkLogSummary>;
  /**
   * A failed turn already owned by automatic recovery keeps its own recovery
   * notice; a second "response stopped" row would offer a competing retry.
   */
  suppressResponseFailureTurnId?: TurnId | null;
}): MessagesTimelineRow[] {
  const { entries: timelineEntries, completionAfter: completionDividerAfterEntryId } =
    repairAcpAssistantMarkdown({
      entries: input.timelineEntries,
      historicalWork: input.historicalWorkLogSummariesByTurnId,
      completionAfter: input.completionDividerAfterEntryId,
    });
  const nextRows: MessagesTimelineRow[] = [];
  const primarySummaryKeys = new Set<string>();
  const primarySummaryCountByTurn = new Map<TurnId, number>();
  const providerByTurn = new Map<TurnId, ProviderDriverKind>();
  const policyErrors = new Map<TurnId, ClaudeRefusalKey | null>();
  const rememberPolicyError = (entry: WorkLogEntry) => {
    const diagnostic = entry.providerDiagnostic;
    if (
      entry.turnId &&
      diagnostic?.category === "usage-policy" &&
      diagnostic.summary.status === "error" &&
      diagnostic.summary.subject.kind === "root"
    ) {
      policyErrors.set(entry.turnId, diagnostic.claudeRefusalKey ?? null);
    }
  };
  for (const entry of input.timelineEntries) {
    if (entry.kind === "work") rememberPolicyError(entry.entry);
    if (
      entry.kind === "work" &&
      entry.entry.turnId &&
      entry.entry.turnConfiguration &&
      !providerByTurn.has(entry.entry.turnId)
    ) {
      providerByTurn.set(entry.entry.turnId, entry.entry.turnConfiguration.provider);
    }
    if (entry.kind !== "provider-summary") continue;
    primarySummaryKeys.add(entry.operationKey);
    primarySummaryCountByTurn.set(
      entry.turnId,
      (primarySummaryCountByTurn.get(entry.turnId) ?? 0) + 1,
    );
  }
  const insertedHistoricalWorkTurnIds = new Set<TurnId>();
  const durationStartByMessageId = computeMessageDurationStart(
    input.timelineEntries.flatMap((entry) => (entry.kind === "message" ? [entry.message] : [])),
  );
  const pushHistoricalWorkRow = (turnId: TurnId | null | undefined, anchorCreatedAt: string) => {
    if (turnId === null || turnId === undefined || insertedHistoricalWorkTurnIds.has(turnId)) {
      return;
    }
    const savedSummary = input.historicalWorkLogSummariesByTurnId?.get(turnId);
    if (!savedSummary) {
      return;
    }
    const primaryCount = primarySummaryCountByTurn.get(turnId) ?? 0;
    const summary =
      primaryCount === 0
        ? savedSummary
        : {
            ...savedSummary,
            previewEntries: savedSummary.previewEntries.filter((entry) => {
              const key = primaryClaudeSummaryKey(entry);
              return key === undefined || !primarySummaryKeys.has(key);
            }),
            snapshotEntryCount: Math.max(0, savedSummary.snapshotEntryCount - primaryCount),
          };
    insertedHistoricalWorkTurnIds.add(turnId);
    nextRows.push({
      kind: "historical-work",
      id: `${summary.before ? "earlier-work" : "historical-work"}:${turnId}`,
      createdAt:
        summary.previewEntries.at(-1)?.createdAt ??
        summary.subagentEntries?.at(-1)?.createdAt ??
        anchorCreatedAt,
      turnId,
      summary,
    });
  };

  // Manual compaction creates a provider turn without a chat message. Once a
  // later turn is current, its work log still needs an anchor of its own. Use
  // bounded snapshot previews; do not load old activity pages just to place it.
  const anchoredTurnIds = new Set(
    input.timelineEntries.flatMap((entry) => {
      const turnId =
        entry.kind === "message"
          ? messageTimelineTurnId(entry.message)
          : entry.kind === "work"
            ? entry.entry.turnId
            : entry.kind === "provider-summary"
              ? entry.turnId
              : null;
      return turnId ? [turnId] : [];
    }),
  );
  const unanchoredWork = [...(input.historicalWorkLogSummariesByTurnId?.values() ?? [])]
    .flatMap((summary) => {
      if (anchoredTurnIds.has(summary.turnId)) return [];
      const createdAt =
        summary.previewEntries.at(-1)?.createdAt ??
        summary.subagentEntries?.at(-1)?.createdAt ??
        summary.before?.createdAt;
      return createdAt ? [{ turnId: summary.turnId, createdAt }] : [];
    })
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  let unanchoredIndex = 0;
  // Turn content (work, assistant text, steers) follows the user message that
  // started it. Hold the failure until the next user message of another turn,
  // or the end, so it lands after everything the failed turn produced.
  const emittedResponseFailureTurnIds = new Set<TurnId>();
  let pendingResponseFailure: {
    turnId: TurnId;
    userMessageId: MessageId;
    createdAt: string;
  } | null = null;
  const flushResponseFailure = () => {
    if (!pendingResponseFailure) return;
    const { turnId } = pendingResponseFailure;
    // A chat can switch providers. A validated Claude key can outlive the
    // configuration row, but a generic policy error alone cannot identify Claude.
    const historical = input.historicalWorkLogSummariesByTurnId?.get(turnId);
    const provider = providerByTurn.get(turnId) ?? historical?.provider;
    if (historical && !policyErrors.has(turnId)) {
      for (const entry of historical.previewEntries) {
        if (entry.turnId === turnId) rememberPolicyError(entry);
      }
    }
    const key = policyErrors.get(turnId);
    nextRows.push({
      kind: "response-failure",
      id: `response-failure:${turnId}`,
      createdAt: nextRows.at(-1)?.createdAt ?? pendingResponseFailure.createdAt,
      turnId,
      userMessageId: pendingResponseFailure.userMessageId,
      provider,
      ...(key !== undefined && (provider === "claudeAgent" || (!provider && key !== null))
        ? { claudeRefusalKey: key }
        : {}),
    });
    pendingResponseFailure = null;
  };
  const pushUnanchoredWorkBefore = (createdAt?: string) => {
    while (unanchoredIndex < unanchoredWork.length) {
      const anchor = unanchoredWork[unanchoredIndex]!;
      if (createdAt !== undefined && anchor.createdAt > createdAt) break;
      pushHistoricalWorkRow(anchor.turnId, anchor.createdAt);
      unanchoredIndex++;
    }
  };

  for (let index = 0; index < timelineEntries.length; index += 1) {
    const timelineEntry = timelineEntries[index];
    if (!timelineEntry) {
      continue;
    }
    pushUnanchoredWorkBefore(timelineEntry.createdAt);

    if (
      timelineEntry.kind === "question-resolution" ||
      timelineEntry.kind === "subagent-limit-warning"
    ) {
      // Public notices are visible conversation metadata, not a user or
      // assistant message, root completion, or a new anchor for provider work.
      nextRows.push(timelineEntry);
      continue;
    }

    if (timelineEntry.kind === "provider-summary") {
      pushHistoricalWorkRow(timelineEntry.turnId, timelineEntry.createdAt);
      nextRows.push(timelineEntry);
      if (completionDividerAfterEntryId === timelineEntry.id) {
        nextRows.push({
          kind: "completion-divider",
          id: `completion-divider:${timelineEntry.id}`,
          createdAt: timelineEntry.createdAt,
          completionSummary: input.completionSummary ?? null,
        });
      }
      continue;
    }

    if (timelineEntry.kind === "work") {
      const groupedEntries = [timelineEntry.entry];
      let cursor = index + 1;
      while (cursor < timelineEntries.length) {
        const nextEntry = timelineEntries[cursor];
        if (!nextEntry || nextEntry.kind !== "work") break;
        const nextAnchor = unanchoredWork[unanchoredIndex];
        if (nextAnchor && nextAnchor.createdAt <= nextEntry.createdAt) break;
        groupedEntries.push(nextEntry.entry);
        cursor += 1;
      }
      nextRows.push({
        kind: "work",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        groupedEntries,
      });
      if (
        completionDividerAfterEntryId !== null &&
        groupedEntries.some((entry) => entry.id === completionDividerAfterEntryId)
      ) {
        nextRows.push({
          kind: "completion-divider",
          id: `completion-divider:${completionDividerAfterEntryId}`,
          createdAt: groupedEntries.at(-1)?.createdAt ?? timelineEntry.createdAt,
          completionSummary: input.completionSummary ?? null,
        });
      }
      index = cursor - 1;
      continue;
    }

    if (timelineEntry.kind === "proposed-plan") {
      nextRows.push({
        kind: "proposed-plan",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        proposedPlan: timelineEntry.proposedPlan,
      });
      if (completionDividerAfterEntryId === timelineEntry.id) {
        nextRows.push({
          kind: "completion-divider",
          id: `completion-divider:${timelineEntry.id}`,
          createdAt: timelineEntry.createdAt,
          completionSummary: input.completionSummary ?? null,
        });
      }
      continue;
    }

    if (timelineEntry.kind === "visualization") {
      nextRows.push({
        kind: "visualization",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        visualization: timelineEntry.visualization,
      });
      if (completionDividerAfterEntryId === timelineEntry.id)
        nextRows.push({
          kind: "completion-divider",
          id: `completion-divider:${timelineEntry.id}`,
          createdAt: timelineEntry.createdAt,
          completionSummary: input.completionSummary ?? null,
        });
      continue;
    }
    const message = timelineEntry.message;
    if (message.role !== "user") {
      pushHistoricalWorkRow(messageTimelineTurnId(message), message.createdAt);
    } else if (
      pendingResponseFailure !== null &&
      messageTimelineTurnId(message) !== pendingResponseFailure.turnId
    ) {
      flushResponseFailure();
    }

    nextRows.push({
      kind: "message",
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message,
      ...(timelineEntry.displayMarkdown !== undefined
        ? { displayMarkdown: timelineEntry.displayMarkdown }
        : {}),
      durationStart: durationStartByMessageId.get(message.id) ?? message.createdAt,
      completionSummary: null,
      showAssistantCopyButton: message.role === "assistant",
      revertTurnCount:
        message.role === "user" ? input.revertTurnCountByUserMessageId.get(message.id) : undefined,
    });
    if (message.role === "user") {
      pushHistoricalWorkRow(messageTimelineTurnId(message), message.createdAt);
      const failedTurn = message.originatingTurn;
      if (
        failedTurn?.state === "error" &&
        failedTurn.turnId !== input.suppressResponseFailureTurnId &&
        !emittedResponseFailureTurnIds.has(failedTurn.turnId)
      ) {
        emittedResponseFailureTurnIds.add(failedTurn.turnId);
        pendingResponseFailure = {
          turnId: failedTurn.turnId,
          userMessageId: message.id,
          createdAt: message.createdAt,
        };
      }
    }
    if (completionDividerAfterEntryId === timelineEntry.id) {
      nextRows.push({
        kind: "completion-divider",
        id: `completion-divider:${timelineEntry.id}`,
        createdAt: timelineEntry.createdAt,
        completionSummary: input.completionSummary ?? null,
      });
    }
  }

  pushUnanchoredWorkBefore();
  flushResponseFailure();

  if (input.isWorking && input.showWorkingIndicator !== false) {
    nextRows.push({
      kind: "working",
      id: "working-indicator-row",
      createdAt: input.activeTurnStartedAt,
    });
  }

  return nextRows;
}

export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const next = new Map<string, MessagesTimelineRow>();
  let anyChanged = rows.length !== previous.byId.size;

  const result = rows.map((row, index) => {
    const prevRow = previous.byId.get(row.id);
    const nextRow = prevRow && isRowUnchanged(prevRow, row) ? prevRow : row;
    next.set(row.id, nextRow);
    if (!anyChanged && previous.result[index] !== nextRow) {
      anyChanged = true;
    }
    return nextRow;
  });

  return anyChanged ? { byId: next, result } : previous;
}

/** Shallow field comparison per row variant — avoids deep equality cost. */
function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false;

  switch (a.kind) {
    case "subagent-limit-warning": {
      const current = b as typeof a;
      return (
        a.createdAt === current.createdAt &&
        a.turnId === current.turnId &&
        a.requestedLimit === current.requestedLimit
      );
    }
    case "question-resolution": {
      const current = b as typeof a;
      return (
        a.createdAt === current.createdAt &&
        a.turnId === current.turnId &&
        a.action === current.action &&
        a.questionCount === current.questionCount &&
        (a.items === current.items ||
          (a.items !== null &&
            current.items !== null &&
            a.items.length === current.items.length &&
            a.items.every((item, index) => {
              const other = current.items![index]!;
              if (
                item.question.id !== other.question.id ||
                item.question.header !== other.question.header ||
                item.question.question !== other.question.question
              )
                return false;
              if (!("answer" in item))
                return !("answer" in other) && item.disposition === other.disposition;
              if (!("answer" in other)) return false;
              return typeof item.answer === "string"
                ? item.answer === other.answer
                : typeof other.answer !== "string" &&
                    item.answer.length === other.answer.length &&
                    item.answer.every(
                      (answer, answerIndex) => answer === other.answer[answerIndex],
                    );
            })))
      );
    }
    case "provider-summary": {
      const current = b as typeof a;
      return (
        a.createdAt === current.createdAt &&
        a.turnId === current.turnId &&
        a.operationKey === current.operationKey &&
        Equal.equals(a.summary, current.summary)
      );
    }
    case "visualization":
      return a.visualization === (b as typeof a).visualization;
    case "working":
      return a.createdAt === (b as typeof a).createdAt;
    case "response-failure": {
      const current = b as typeof a;
      return (
        a.createdAt === current.createdAt &&
        a.turnId === current.turnId &&
        a.userMessageId === current.userMessageId &&
        a.provider === current.provider &&
        a.claudeRefusalKey === current.claudeRefusalKey
      );
    }

    case "proposed-plan":
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case "completion-divider":
      return (
        a.createdAt === (b as typeof a).createdAt &&
        a.completionSummary === (b as typeof a).completionSummary
      );

    case "work":
      return (
        a.workSummary === (b as typeof a).workSummary &&
        a.summaryAbove === (b as typeof a).summaryAbove &&
        Equal.equals(a.groupedEntries, (b as typeof a).groupedEntries)
      );

    case "historical-work": {
      const bh = b as typeof a;
      return (
        a.createdAt === bh.createdAt &&
        a.turnId === bh.turnId &&
        Equal.equals(a.summary, bh.summary)
      );
    }

    case "message": {
      const bm = b as typeof a;
      return (
        a.message === bm.message &&
        a.displayMarkdown === bm.displayMarkdown &&
        a.durationStart === bm.durationStart &&
        a.completionSummary === bm.completionSummary &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.revertTurnCount === bm.revertTurnCount
      );
    }
  }
}
