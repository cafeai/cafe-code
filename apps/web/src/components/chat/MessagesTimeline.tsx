import { useUiLocale, useUiPresentation } from "~/i18n";
import { findCafeSecretRanges } from "@cafecode/shared/cafeSecrets";
import { useCafeSecretHistory } from "../../cafeSecrets/useCafeSecretHistory";
import { cafeSecretHistoryText } from "../../cafeSecrets/historyText";
import { flushSync } from "react-dom";
import { uiFormatNumber, uiText, type UiLocale } from "@cafecode/shared/i18n";
import { UiMessage } from "~/i18n";
import { FileAttachmentPill } from "./FileAttachmentPill";
import { TurnConfigurationWorkEntry } from "./TurnConfigurationWorkEntry";
import { InspectableWorkEntry } from "./InspectableWorkEntry";
import { ClaudeCommandWorkEntry, ProviderSummaryWorkEntry } from "./ProviderOperationWorkEntry";
import { ProviderSummaryDialog } from "./ProviderSummaryDialog";
import { compactCommandPreview, type ProviderPublicSummary } from "./providerOperationVisibility";
import { ProviderDiagnosticWorkEntry } from "./ProviderDiagnosticWorkEntry";
import {
  providerDiagnosticCategoryPresentation,
  type ProviderDiagnosticAction,
} from "../../providerDiagnostic";
import {
  CHAT_IMAGE_MAX_BYTES,
  PROVIDER_DISPLAY_NAMES,
  OrchestrationThreadTurnActivityPage,
  type EnvironmentId,
  type EditorId,
  type MessageId,
  type OrchestrationThreadActivity,
  type OrchestrationThreadActivityCursor,
  type ProviderDriverKind,
  type ServerProviderSkill,
  type ThreadId,
  type TurnId,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";
import {
  createContext,
  createElement,
  memo,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { LegendList, type LegendListRef, type OnViewableItemsChanged } from "@legendapp/list/react";
import {
  deriveTimelineEntries,
  deriveSubagentWorkEntries,
  deriveWorkLogEntries,
  primaryClaudeSummaryKey,
  reconcileSubagentWorkEntryRuntime,
  formatElapsed,
  workLogDisplayLabel,
  workLogDisplayToolTitle,
  type HistoricalWorkLogSummary,
  type WorkLogEntry,
} from "../../session-logic";
import type { SubagentRuntimeContext } from "../../subagent-activity";
import type { ChatMessage } from "../../types";
import type { SteerMessageReceipt } from "../ChatView.logic";
import ChatMarkdown from "../ChatMarkdown";
import {
  AudioLinesIcon,
  BotIcon,
  CheckIcon,
  CheckCheckIcon,
  CircleAlertIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  EyeIcon,
  FileTextIcon,
  FilmIcon,
  GitForkIcon,
  GlobeIcon,
  HammerIcon,
  ImageIcon,
  ChevronRightIcon,
  CircleHelpIcon,
  ClockIcon,
  MonitorIcon,
  PencilIcon,
  RotateCcwIcon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
  type LucideIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { CornerSparkles, VisualLayers } from "../../renderPlugins/useRenderSlot";
import { advanceTyping, shouldAnimateAppend, TYPING_BURST_MS } from "./assistantTyping";
import { useDelayedFlag } from "../../hooks/useDelayedFlag";
import { buildExpandedImagePreview, ExpandedImagePreview } from "./ExpandedImagePreview";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { MessageCopyButton } from "./MessageCopyButton";
import { anchoredToastManager, stackedThreadToast, toastManager } from "../ui/toast";
import { findCopyableMessageLink } from "./messageLinkContextMenu";
import { useRelayImageResource } from "../../environments/relay/media";
import { copyTextToClipboard } from "../../lib/copyToClipboard";
import {
  computeStableMessagesTimelineRows,
  withStreamingMessage,
  MAX_VISIBLE_WORK_LOG_ENTRIES,
  deriveHistoricalWorkLogDisplayState,
  deriveMessagesTimelineRows,
  mergeHistoricalSubagentEntries,
  normalizeCompactToolLabel,
  resolveAssistantMessageCopyState,
  type StableMessagesTimelineRowsState,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { Spin } from "../ui/spinner";
import {
  type ChatCopyFormat,
  type DefaultEditorSelection,
  type TimestampFormat,
} from "@cafecode/contracts/settings";
import { formatTimestamp } from "../../timestampFormat";
import { VisualizationCard } from "../visualizations/VisualizationCard";
import { visualizationEntryIdentity } from "../visualizations/visualizationEntryIdentity";
import type { VisualizationHistoryViewport } from "../visualizations/visualizationHistoryController";
import type { VisualizationPane } from "../visualizations/VisualizationViewerProvider";
import { createVisualizationTimelineScrollOwner } from "../visualizations/visualizationTimelineScroll";
import { hasOnScreenKeyboard, useHasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { useLongPress } from "../../hooks/useTouchGestures";
import {
  isWholeMessageSelection,
  prepareChatMessageMarkdownCopyText,
  shouldUseMarkdownSelectionCopy,
} from "../../lib/chatClipboard";

import { ChatInlineText } from "./ChatInlineText";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { isAbsolutePath } from "../../path-links";
import { readLocalApi } from "../../localApi";
import { getLocalShellCapabilities } from "../../localCapabilities";
import { readEnvironmentApi } from "../../environmentApi";
import { useSettings } from "../../hooks/useSettings";
import { useServerAvailableEditors } from "../../rpc/serverState";
import {
  extractOpenablePathTokensFromFields,
  isTimelinePhysicallyAtEnd,
  isTimelineScrolledToEnd,
  measureTimelineCurrentMessagePosition,
  resolveFileOpenEditor,
  resolveWorkspaceFilePath,
} from "./MessagesTimeline.helpers";
import {
  rememberTimelineView,
  resolveInitialTimelinePosition,
  type TimelineViewPosition,
} from "./timelineViewState";
import {
  summarizeTimelineScrollMetrics,
  type TimelineScrollDebugEventInput,
  type TimelineScrollDebugListState,
} from "./timelineScrollDebug";
import { useInlineWorkLog } from "./useInlineWorkLog";
import {
  groupComputerUseEntries,
  workAnchorTurnId,
  workEntryFailed,
  workPreview,
} from "./inlineWorkLog";
import { mergeWorkLogRangeEntries } from "./WorkLogRangeReader.logic";
import {
  createWorkLogBookmark,
  useWorkLogRangeReader,
  type WorkLogBookmark,
  type WorkLogBookmarkMode,
} from "./useWorkLogRangeReader";
import { useHistoricalWorkLogPresence } from "./useHistoricalWorkLogPresence";
import {
  activityCursor,
  compareActivityCursors,
  cursorKey,
  deriveEarlierWorkLogEntries,
  EARLIER_WORK_LOG_RETAINED_LIMIT,
  mergeEarlierWorkLogPages,
  validateEarlierWorkLogPage,
} from "./EarlierWorkLog.logic";
import { SubagentRosterRow, type SubagentRosterEntry } from "../subagents/SubagentRosterRow";
import { SubagentDetailView, type SubagentDetailSelection } from "./SubagentDetailView";
import { ScheduledFollowupConversation } from "./ScheduledFollowupConversation";
import type { ScheduledFollowupsContext } from "./ScheduledFollowups";

export {
  extractOpenablePathTokens,
  isTimelineCurrentMessageOffscreenBelow,
  isTimelineScrolledToEnd,
  resolveFileOpenEditor,
  resolveWorkspaceFilePath,
} from "./MessagesTimeline.helpers";

// ---------------------------------------------------------------------------
// Context — shared state consumed by every row component via Context.
// Propagates through LegendList's memo boundaries for shared callbacks and
// non-row-scoped state. `nowIso` is intentionally excluded — self-ticking
// components (WorkingTimer, LiveElapsed) handle it.
// ---------------------------------------------------------------------------

interface TimelineRowSharedState {
  visualizationPane?: VisualizationPane;
  visualizationRuntimeMode: import("@cafecode/contracts").RuntimeMode | null;
  generatedVisualizationAdmissionReady: boolean;
  onVisualizationScrollIntent: (deltaY: number) => boolean | void;
  onVisualizationLayoutIntent: (anchor: HTMLElement, height: number) => (() => void) | undefined;
  subagentRuntimeSession: SubagentRuntimeContext | null;
  timestampFormat: TimestampFormat;
  activeProvider: ProviderDriverKind | null;
  markdownCwd: string | undefined;
  additionalWorkspaceRoots: ReadonlyArray<string>;
  workspaceRoot: string | undefined;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  activeThreadId: ThreadId | null;
  activeThreadEnvironmentId: EnvironmentId;
  visitWorkTurn: (turnId: TurnId) => void;
  expandedWork: Map<string, WorkLogBookmark>;
  onHistoricalWorkLogPresenceResolved: (turnId: TurnId, hasWorkLog: boolean) => void;
  /** Known primary prose only; older unloaded history remains independently readable. */
  primarySummaryKeys: ReadonlySet<string>;
  onRevertUserMessage: (messageId: MessageId) => void;
  failedUserMessageIds?: ReadonlySet<MessageId> | undefined;
  onResendUserMessage?: ((messageId: MessageId) => void) | undefined;
  onEditFailedMessage?: ((messageId: MessageId) => void) | undefined;
  onDeleteFailedMessage?: ((messageId: MessageId) => void) | undefined;
  resentMessageIds?: ReadonlySet<MessageId> | undefined;
  awaitingDeliveryMessageIds?: ReadonlySet<MessageId> | undefined;
  steerReceipts?: ReadonlyMap<MessageId, SteerMessageReceipt> | undefined;
  onForkMessage?: ((messageId: MessageId) => void) | undefined;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onOpenSubagentDetail: (workEntry: WorkLogEntry, trigger: HTMLButtonElement) => void;
  onOpenPublicSummary: (workEntry: WorkLogEntry, trigger: HTMLButtonElement) => void;
  /** Opens this chat's own composer controls; absent where none exist. */
  onProviderDiagnosticAction?: ((action: ProviderDiagnosticAction) => void) | undefined;
  /** Stable, mutable tracker of rows appended live after first ready. */
  rowEntrances: TimelineRowEntranceTracker;
}

/**
 * Only rows appended live after the timeline's first ready render get an
 * entrance animation (docs/style-guide.md §8). LegendList keys row content by
 * item id and re-mounts rows as they scroll back into view; those re-mounts,
 * the initial history, bulk hydration and streaming updates never animate.
 */
interface TimelineRowEntranceTracker {
  /** Row ids seen since first ready; null until the timeline is ready. */
  knownIds: Set<string> | null;
  /** Live-appended ids awaiting their first mount, with append time. */
  readonly pendingSince: Map<string, number>;
}

// A live append only animates if its row mounts promptly; one scrolled into
// view much later is just content, not a new message.
const ROW_ENTRANCE_WINDOW_MS = 1_000;
// A single update that introduces more rows than this is a history/backfill
// load, not something the user just watched arrive.
const ROW_ENTRANCE_MAX_BATCH = 4;

function trackTimelineRowEntrances(
  tracker: TimelineRowEntranceTracker,
  rows: ReadonlyArray<MessagesTimelineRow>,
  ready: boolean,
): void {
  if (!ready) {
    // Hydration can deliver history in several commits. Everything present
    // before the conversation is ready is the baseline, never "new".
    tracker.knownIds = null;
    tracker.pendingSince.clear();
    return;
  }
  if (tracker.knownIds === null) {
    tracker.knownIds = new Set(rows.map((row) => row.id));
    return;
  }
  const known = tracker.knownIds;
  const appended = rows.filter((row) => !known.has(row.id));
  if (appended.length === 0) return;
  const now = Date.now();
  for (const row of appended) {
    known.add(row.id);
    // A saved work card may arrive after the snapshot, even in a tiny
    // batch. Its appearance between existing messages is history restoration,
    // not a new tool call. Leave live messages and new tool rows alone.
    if (
      row.kind === "historical-work" ||
      (row.kind === "work" && (row.workSummary || row.id.startsWith("work-roster:")))
    )
      continue;
    if (appended.length <= ROW_ENTRANCE_MAX_BATCH) tracker.pendingSince.set(row.id, now);
  }
  for (const [id, since] of tracker.pendingSince) {
    if (now - since > ROW_ENTRANCE_WINDOW_MS) tracker.pendingSince.delete(id);
  }
  // Rows leave the bounded projection window over multi-hour sessions; keep
  // this set proportional to the current rows rather than all history.
  if (known.size > rows.length * 2 + 256) {
    tracker.knownIds = new Set(rows.map((row) => row.id));
  }
}

/** Decided once per row mount, then consumed so a later re-mount stays still. */
function useTimelineRowEntrance(rowId: string): boolean {
  const { rowEntrances } = use(TimelineRowCtx);
  const [animate] = useState(() => {
    const since = rowEntrances.pendingSince.get(rowId);
    return since !== undefined && Date.now() - since <= ROW_ENTRANCE_WINDOW_MS;
  });
  useEffect(() => {
    rowEntrances.pendingSince.delete(rowId);
  }, [rowEntrances, rowId]);
  return animate;
}

interface TimelineRowActivityState {
  messageResendDisabled: boolean;
  /** Edit moves text into the composer, so it waits until the composer is empty. */
  failedMessageEditDisabled: boolean;
  resendingMessageId: MessageId | null;
  isWorking: boolean;
  messageForkDisabled: boolean;
  isRevertingCheckpoint: boolean;
  subagentDetailOpen: boolean;
}

const TimelineRowCtx = createContext<TimelineRowSharedState>(null!);
const TimelineRowActivityCtx = createContext<TimelineRowActivityState>(null!);
const CafeSecretHistoryCtx = createContext<ReadonlyMap<string, string>>(new Map());
const TIMELINE_LIST_HEADER = <div className="h-3 sm:h-4" data-timeline-list-header="true" />;
const TIMELINE_LIST_FOOTER = <div className="h-3 sm:h-4" />;
const EMPTY_TIMELINE_SKILLS: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> = [];
// LegendList expresses this as a fraction of the viewport height. A value near
// one treats almost a full screen of review scrolling as still being at the
// tail, so the next streaming layout update can pull the user back down. Keep
// only a small sub-line allowance for measurement jitter.
const TIMELINE_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0.01;
const TIMELINE_SUBMIT_STICK_TO_END_WINDOW_MS = 1_500;
const TIMELINE_SUBMIT_STICK_TO_END_FRAME_ATTEMPTS = 8;
const TIMELINE_SUBMIT_STICK_TO_END_SETTLE_TIMEOUTS_MS = [80, 180, 360, 720] as const;
const HISTORICAL_WORK_LOG_PREVIEW_LIMIT = 6;
const HISTORICAL_WORK_LOG_PAGE_SIZE = 24;
const HISTORICAL_WORK_LOG_SHOW_ALL_LIMIT = 1_000;
// Data-change anchoring can fight explicit tail following because a submitted
// message and its working row are data changes. Enable it only after the user
// has detached from the tail. Size anchoring remains active in both modes so
// rows above the viewport can settle without moving the visible conversation.
const TIMELINE_FOLLOW_VISIBLE_CONTENT_POSITION = {
  data: false,
  size: true,
} as const;
const TIMELINE_REVIEW_VISIBLE_CONTENT_POSITION = {
  data: true,
  size: true,
} as const;

// ---------------------------------------------------------------------------
// Props (public API)
// ---------------------------------------------------------------------------

interface MessagesTimelineProps {
  visualizationPane?: VisualizationPane;
  /** Canonical received exact-thread policy, never the editable composer draft. */
  visualizationRuntimeMode?: import("@cafecode/contracts").RuntimeMode | null;
  /** Explicit selected-message native fork. Omitted for unsupported providers. */
  onForkMessage?: ((messageId: MessageId) => void) | undefined;
  messageForkDisabled?: boolean;
  /** Live saved follow-ups are visible without opening the separate Tasks rail. */
  scheduledFollowups?: ScheduledFollowupsContext;
  /** Missing session evidence is explicitly unknown, never implicitly live. */
  subagentRuntimeSession?: SubagentRuntimeContext | null;
  /** True until the detail stream has delivered its first complete snapshot. */
  isThreadHistoryHydrating?: boolean;
  isWorking: boolean;
  showWorkingIndicator?: boolean;
  activeTurnInProgress: boolean;
  activeTurnId?: TurnId | null;
  activeTurnStartedAt: string | null;
  listRef: React.RefObject<LegendListRef | null>;
  timelineEntries: ReturnType<typeof deriveTimelineEntries>;
  streamingMessage?: ChatMessage | null | undefined;
  historicalWorkLogSummariesByTurnId?: Parameters<
    typeof deriveMessagesTimelineRows
  >[0]["historicalWorkLogSummariesByTurnId"];
  /** Invalidates empty saved-history evidence once per new turn, not per token. */
  historyRevision?: string;
  completionDividerAfterEntryId: string | null;
  completionSummary: string | null;
  revertTurnCountByUserMessageId: Map<MessageId, number>;
  onRevertUserMessage: (messageId: MessageId) => void;
  failedUserMessageIds?: ReadonlySet<MessageId> | undefined;
  onResendUserMessage?: ((messageId: MessageId) => void) | undefined;
  /** Moves a local unsent row back into the composer and removes the row. */
  onEditFailedMessage?: ((messageId: MessageId) => void) | undefined;
  /** Discards a local unsent row; never touches server history. */
  onDeleteFailedMessage?: ((messageId: MessageId) => void) | undefined;
  failedMessageEditDisabled?: boolean;
  /** Saved unsent messages already sent again in this view. */
  resentMessageIds?: ReadonlySet<MessageId> | undefined;
  /** Saved messages still held in the follow-up queue for delivery. */
  awaitingDeliveryMessageIds?: ReadonlySet<MessageId> | undefined;
  steerReceipts?: ReadonlyMap<MessageId, SteerMessageReceipt> | undefined;
  /** Failed turn owned by automatic recovery; no competing retry row. */
  automaticRecoveryTurnId?: TurnId | null;
  messageResendDisabled?: boolean;
  resendingMessageId?: MessageId | null;
  isRevertingCheckpoint: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  activeThreadEnvironmentId: EnvironmentId;
  activeProvider: ProviderDriverKind | null;
  markdownCwd: string | undefined;
  additionalWorkspaceRoots?: ReadonlyArray<string>;
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  activeThreadId?: ThreadId;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  stickToEndRevision: number;
  autoFollowTail: boolean;
  /**
   * Fade the bottom edge while content sits below it (the reader has scrolled
   * away from the tail). Presentation only; it never affects scroll state.
   */
  fadeBottomEdge?: boolean;
  /** Icon-only square control pinned inside the timeline's top-right corner. */
  scrollControl?: ReactNode;
  initialViewPosition?: TimelineViewPosition | null;
  viewPositionCache?: Map<string, TimelineViewPosition>;
  viewPositionKey?: string;
  onIsAtEndChange: (isAtEnd: boolean) => void;
  onCurrentMessageOffscreenBelowChange?: ((offscreenBelow: boolean) => void) | undefined;
  onCurrentMessageTopOffscreenAboveChange?: ((topOffscreenAbove: boolean) => void) | undefined;
  cancelStickToEndRef?: RefObject<(() => void) | null> | undefined;
  /** Fresh loaded-list native geometry only, not optimistic follow/submit state. */
  onObservedBottom?: (() => void) | undefined;
  /** Exact loaded native-list visibility; only compact history read positioning. */
  onVisualizationHistoryViewport?: (viewport: VisualizationHistoryViewport) => void;
  onUserScrollIntent: () => void;
  onDebugScrollEvent?: (event: TimelineScrollDebugEventInput) => void;
  selectedSubagent?: SubagentDetailSelection | null;
  onOpenSubagentDetail?: (workEntry: WorkLogEntry, trigger: HTMLButtonElement) => void;
  onCloseSubagentDetail?: () => void;
  /**
   * Navigation shortcuts from provider error guidance (model picker, model
   * options, provider settings). Never retries, sends or changes settings.
   */
  onProviderDiagnosticAction?: ((action: ProviderDiagnosticAction) => void) | undefined;
}

// ---------------------------------------------------------------------------
// MessagesTimeline — list owner
// ---------------------------------------------------------------------------

export const MessagesTimeline = memo(function MessagesTimeline({
  visualizationPane,
  visualizationRuntimeMode = null,
  onForkMessage,
  messageForkDisabled = false,
  scheduledFollowups,
  isThreadHistoryHydrating = false,
  isWorking,
  showWorkingIndicator = true,
  activeTurnInProgress,
  activeTurnId,
  activeTurnStartedAt,
  listRef,
  timelineEntries,
  streamingMessage,
  historicalWorkLogSummariesByTurnId,
  historyRevision,
  completionDividerAfterEntryId,
  completionSummary,
  revertTurnCountByUserMessageId,
  onRevertUserMessage,
  failedUserMessageIds,
  onResendUserMessage,
  onEditFailedMessage,
  onDeleteFailedMessage,
  failedMessageEditDisabled = false,
  resentMessageIds,
  awaitingDeliveryMessageIds,
  steerReceipts,
  automaticRecoveryTurnId = null,
  messageResendDisabled = false,
  resendingMessageId = null,
  isRevertingCheckpoint,
  onImageExpand,
  activeThreadEnvironmentId,
  activeProvider,
  subagentRuntimeSession = null,
  markdownCwd,
  additionalWorkspaceRoots = [],
  timestampFormat,
  workspaceRoot,
  activeThreadId: activeThreadIdProp,
  skills = EMPTY_TIMELINE_SKILLS,
  stickToEndRevision,
  autoFollowTail,
  fadeBottomEdge = false,
  scrollControl,
  initialViewPosition = null,
  viewPositionCache,
  viewPositionKey,
  onIsAtEndChange,
  onCurrentMessageOffscreenBelowChange,
  onCurrentMessageTopOffscreenAboveChange,
  cancelStickToEndRef,
  onObservedBottom,
  onVisualizationHistoryViewport,
  onUserScrollIntent,
  onDebugScrollEvent,
  selectedSubagent: controlledSelectedSubagent,
  onOpenSubagentDetail: controlledOpenSubagentDetail,
  onCloseSubagentDetail: controlledCloseSubagentDetail,
  onProviderDiagnosticAction,
}: MessagesTimelineProps) {
  const uiLocale = useUiLocale();

  const timelineElementRef = useRef<HTMLDivElement | null>(null);
  const activeThreadId = activeThreadIdProp ?? null;
  const userMessageTexts = useMemo(
    () =>
      timelineEntries.flatMap((entry) =>
        entry.kind === "message" && entry.message.role === "user" ? [entry.message.text] : [],
      ),
    [timelineEntries],
  );
  const secretValues = useCafeSecretHistory({
    environmentId: activeThreadEnvironmentId,
    threadId: activeThreadId,
    texts: userMessageTexts,
  });
  const primarySummaryKeys = useMemo(
    () =>
      new Set(
        timelineEntries.flatMap((entry) =>
          entry.kind === "provider-summary" ? [entry.operationKey] : [],
        ),
      ),
    [timelineEntries],
  );
  const chatCopyFormat = useSettings((settings) => settings.chatCopyFormat);
  const {
    rangeSupport,
    summaries: visibleHistoricalWorkLogSummariesByTurnId,
    recordPresence: recordHistoricalWorkLogPresence,
  } = useHistoricalWorkLogPresence({
    environmentId: activeThreadEnvironmentId,
    threadId: activeThreadId,
    summaries: historicalWorkLogSummariesByTurnId,
    historyRevision,
  });
  const rawRows = useMemo(
    () =>
      deriveMessagesTimelineRows({
        timelineEntries,
        completionDividerAfterEntryId,
        completionSummary,
        isWorking,
        showWorkingIndicator,
        activeTurnStartedAt,
        revertTurnCountByUserMessageId,
        ...(visibleHistoricalWorkLogSummariesByTurnId !== undefined
          ? { historicalWorkLogSummariesByTurnId: visibleHistoricalWorkLogSummariesByTurnId }
          : {}),
        suppressResponseFailureTurnId: automaticRecoveryTurnId,
      }),
    [
      timelineEntries,
      completionDividerAfterEntryId,
      completionSummary,
      isWorking,
      showWorkingIndicator,
      activeTurnStartedAt,
      revertTurnCountByUserMessageId,
      visibleHistoricalWorkLogSummariesByTurnId,
      automaticRecoveryTurnId,
    ],
  );
  const {
    rows: positionedRows,
    visit: visitWorkTurn,
    expanded: expandedWork,
  } = useInlineWorkLog({
    rows: rawRows,
    environmentId: activeThreadEnvironmentId,
    threadId: activeThreadId,
    rangeSupport,
    windowTurn: useMemo(() => {
      if (!historicalWorkLogSummariesByTurnId) return undefined;
      for (const summary of historicalWorkLogSummariesByTurnId.values()) {
        if (summary.before) return summary.turnId;
      }
      return undefined;
    }, [historicalWorkLogSummariesByTurnId]),
  });
  const rows = useStableRows(positionedRows);
  // One stable, deliberately mutable tracker per mounted timeline (the
  // timeline remounts per chat). Tracking runs during render so a
  // live-appended row knows it is new on its first mount; it is idempotent for
  // the same rows, so repeated or concurrent renders agree.
  const [rowEntranceTracker] = useState<TimelineRowEntranceTracker>(() => ({
    knownIds: null,
    pendingSince: new Map(),
  }));
  const rowEntrances = useMemo(() => {
    trackTimelineRowEntrances(rowEntranceTracker, rows, !isThreadHistoryHydrating);
    return rowEntranceTracker;
  }, [isThreadHistoryHydrating, rowEntranceTracker, rows]);
  const [internalSelectedSubagent, setInternalSelectedSubagent] =
    useState<SubagentDetailSelection | null>(null);
  const selectedSubagent =
    controlledSelectedSubagent === undefined
      ? internalSelectedSubagent
      : controlledSelectedSubagent;
  const selectedSubagentTriggerRef = useRef<HTMLButtonElement | null>(null);
  const subagentDetailBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const openSubagentDetail = useCallback(
    (workEntry: WorkLogEntry, trigger: HTMLButtonElement) => {
      if (!workEntry.subagent) return;
      if (controlledOpenSubagentDetail) {
        controlledOpenSubagentDetail(workEntry, trigger);
        return;
      }
      selectedSubagentTriggerRef.current = trigger;
      setInternalSelectedSubagent({
        environmentId: activeThreadEnvironmentId,
        threadId: activeThreadId,
        rowId: workEntry.id,
        turnId: workEntry.turnId ?? null,
        workEntry: { ...workEntry, subagent: workEntry.subagent },
      });
    },
    [activeThreadEnvironmentId, activeThreadId, controlledOpenSubagentDetail],
  );
  const closeSubagentDetail = useCallback(() => {
    if (controlledCloseSubagentDetail) {
      controlledCloseSubagentDetail();
      return;
    }
    const trigger = selectedSubagentTriggerRef.current;
    setInternalSelectedSubagent(null);
    selectedSubagentTriggerRef.current = null;
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus();
    });
  }, [controlledCloseSubagentDetail]);
  const [selectedPublicSummary, setSelectedPublicSummary] = useState<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | null;
    readonly entryId: string;
    readonly turnId: string | null;
    readonly toolCallId: string | null;
    readonly summary: ProviderPublicSummary;
  } | null>(null);
  const selectedPublicSummaryTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openPublicSummary = useCallback(
    (workEntry: WorkLogEntry, trigger: HTMLButtonElement) => {
      if (!workEntry.publicSummary) return;
      selectedPublicSummaryTriggerRef.current = trigger;
      setSelectedPublicSummary({
        environmentId: activeThreadEnvironmentId,
        threadId: activeThreadId,
        entryId: workEntry.id,
        turnId: workEntry.turnId ?? null,
        toolCallId: workEntry.toolCallId ?? null,
        summary: workEntry.publicSummary,
      });
    },
    [activeThreadEnvironmentId, activeThreadId],
  );
  const handlePublicSummaryDialogOpenChange = useCallback((open: boolean) => {
    if (open) return;
    const trigger = selectedPublicSummaryTriggerRef.current;
    setSelectedPublicSummary(null);
    selectedPublicSummaryTriggerRef.current = null;
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus();
    });
  }, []);
  useEffect(() => {
    // A timeline instance can survive navigation while its thread/environment
    // props change. Never carry a child selection into a different Cafe scope:
    // besides showing stale detail, that would issue a guaranteed-denied RPC
    // using the new thread id and the prior turn/child identity.
    setInternalSelectedSubagent(null);
    selectedSubagentTriggerRef.current = null;
    setSelectedPublicSummary(null);
    selectedPublicSummaryTriggerRef.current = null;
  }, [activeThreadEnvironmentId, activeThreadId]);
  const resolvedSelectedPublicSummary = useMemo<ProviderPublicSummary | null>(() => {
    if (!selectedPublicSummary) return null;
    if (
      selectedPublicSummary.environmentId !== activeThreadEnvironmentId ||
      selectedPublicSummary.threadId !== activeThreadId
    ) {
      return null;
    }
    for (const row of rows) {
      if (row.kind !== "work") continue;
      const current = row.groupedEntries.find(
        (entry) =>
          entry.publicSummary !== undefined &&
          (entry.id === selectedPublicSummary.entryId ||
            (selectedPublicSummary.toolCallId !== null &&
              entry.toolCallId === selectedPublicSummary.toolCallId &&
              (entry.turnId ?? null) === selectedPublicSummary.turnId &&
              entry.publicSummary.provider === selectedPublicSummary.summary.provider)),
      );
      if (current?.publicSummary) return current.publicSummary;
    }
    return selectedPublicSummary.summary;
  }, [activeThreadEnvironmentId, activeThreadId, rows, selectedPublicSummary]);
  const resolvedSelectedSubagent = useMemo(() => {
    if (!selectedSubagent) return null;
    if (
      selectedSubagent.environmentId !== activeThreadEnvironmentId ||
      selectedSubagent.threadId !== activeThreadId
    ) {
      return null;
    }
    // Live child progress continues to update the selected screen. Historical
    // rows own their paged activity locally, so their immutable terminal
    // snapshot remains the fallback when it is not present in the root rows.
    for (const row of rows) {
      const candidates =
        row.kind === "work"
          ? row.groupedEntries
          : row.kind === "historical-work"
            ? (row.summary.subagentEntries ?? [])
            : [];
      const current = candidates.find(
        (entry) =>
          entry.subagent?.id === selectedSubagent.workEntry.subagent.id &&
          (entry.turnId ?? null) === selectedSubagent.turnId,
      );
      if (current?.subagent) {
        const [reconciled] = mergeHistoricalSubagentEntries(
          [selectedSubagent.workEntry],
          [current],
          subagentRuntimeSession,
        );
        return {
          ...selectedSubagent,
          rowId: reconciled?.id ?? current.id,
          workEntry: reconcileSubagentWorkEntryRuntime(
            reconciled ?? { ...current, subagent: current.subagent },
            subagentRuntimeSession,
          ),
        };
      }
    }
    return {
      ...selectedSubagent,
      workEntry: reconcileSubagentWorkEntryRuntime(
        selectedSubagent.workEntry,
        subagentRuntimeSession,
      ),
    };
  }, [activeThreadEnvironmentId, activeThreadId, rows, selectedSubagent, subagentRuntimeSession]);
  const isSubagentDetailOpen = resolvedSelectedSubagent !== null;
  // This is the exhaustive branch shared by both empty/loading returns below.
  // Removing that list is a real lifetime change even in the same Cafe chat;
  // keeping the caller's ref object does not preserve its initial-load proof.
  const willRenderTimelineList = rows.length > 0 || isWorking || isSubagentDetailOpen;
  // The virtualizer retains its legitimate initial target until public onLoad.
  // Do not admit native input during that unfinished bootstrap or fight it with
  // forced offsets. An absent->present list gets a new token; streamed rows,
  // presentation and height updates of the same present list do not reset it.
  const visualizationAdmissionScope = useMemo(
    () =>
      Object.freeze({
        environmentId: activeThreadEnvironmentId,
        threadId: activeThreadId,
        listRef,
        present: willRenderTimelineList,
      }),
    [activeThreadEnvironmentId, activeThreadId, listRef, willRenderTimelineList],
  );
  const currentVisualizationAdmissionScope = useRef<object | null>(null);
  const [loadedVisualizationAdmissionScope, setLoadedVisualizationAdmissionScope] = useState<
    object | null
  >(null);
  const generatedVisualizationAdmissionReady =
    willRenderTimelineList && loadedVisualizationAdmissionScope === visualizationAdmissionScope;
  const historyLoadedScope = useRef<object | null>(null);
  const historyVisibleRows = useRef<{ scope: object; rows: readonly MessagesTimelineRow[] } | null>(
    null,
  );
  const historyRowIndices = useMemo(
    () => new Map(rows.map((row, index) => [row.id, index])),
    [rows],
  );
  const displayedRows = useMemo(
    () => withStreamingMessage(rows, historyRowIndices, streamingMessage),
    [rows, historyRowIndices, streamingMessage],
  );
  useLayoutEffect(() => {
    currentVisualizationAdmissionScope.current = willRenderTimelineList
      ? visualizationAdmissionScope
      : null;
    return () => {
      if (currentVisualizationAdmissionScope.current === visualizationAdmissionScope)
        currentVisualizationAdmissionScope.current = null;
    };
  }, [visualizationAdmissionScope, willRenderTimelineList]);
  const publishHistoryViewport = useCallback(() => {
    const visible = historyVisibleRows.current;
    if (
      !onVisualizationHistoryViewport ||
      currentVisualizationAdmissionScope.current !== visualizationAdmissionScope ||
      historyLoadedScope.current !== visualizationAdmissionScope ||
      visible?.scope !== visualizationAdmissionScope
    )
      return;
    const canonicalTime = (value: string | null) => {
      if (!value || value.length > 64) return null;
      const millis = Date.parse(value);
      if (!Number.isFinite(millis)) return null;
      const normalized = new Date(millis).toISOString();
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(normalized) ? normalized : null;
    };
    const times = visible.rows
      .flatMap((row) => {
        const time = canonicalTime(row.createdAt);
        return time ? [time] : [];
      })
      .toSorted();
    const oldestAt = times[0];
    const visibleNewestAt = times.at(-1);
    if (!oldestAt || !visibleNewestAt) return;
    let lastVisibleIndex = -1;
    for (const row of visible.rows)
      lastVisibleIndex = Math.max(lastVisibleIndex, historyRowIndices.get(row.id) ?? -1);
    if (lastVisibleIndex < 0) return;
    // A long visible message is dated at its start, whereas a chart can be
    // published later during that message. Seek through the next actual row's
    // chronological boundary, not only the visible message's starting time.
    // At the final row, the finite maximum requests only one newest page.
    let newestAt = "9999-12-31T23:59:59.999Z";
    for (let index = lastVisibleIndex + 1; index < rows.length; index += 1) {
      const time = canonicalTime(rows[index]!.createdAt);
      if (time && time >= visibleNewestAt) {
        newestAt = time;
        break;
      }
    }
    const node = listRef.current?.getScrollableNode?.();
    onVisualizationHistoryViewport({
      oldestAt,
      newestAt,
      visibleEntryKeys: visible.rows
        .flatMap((row) =>
          row.kind === "visualization" ? [visualizationEntryIdentity(row.visualization)] : [],
        )
        .slice(0, 128),
      atEnd: node?.isConnected === true && isTimelinePhysicallyAtEnd(node),
    });
  }, [
    historyRowIndices,
    listRef,
    onVisualizationHistoryViewport,
    rows,
    visualizationAdmissionScope,
  ]);
  const handleHistoryViewableItems = useCallback<
    NonNullable<OnViewableItemsChanged<MessagesTimelineRow>>
  >(
    (info) => {
      if (currentVisualizationAdmissionScope.current !== visualizationAdmissionScope) return;
      // Native visibility can arrive before onLoad. Retain only this exact list's
      // compact rows and publish once that public initial-load boundary commits.
      historyVisibleRows.current = {
        scope: visualizationAdmissionScope,
        rows: info.viewableItems.filter((token) => token.isViewable).map((token) => token.item),
      };
      publishHistoryViewport();
    },
    [publishHistoryViewport, visualizationAdmissionScope],
  );
  // Inserting a compact reference can change the next chronological boundary
  // without changing which message keys are visible. Re-evaluate that same
  // received visibility after the actual row model commits.
  useLayoutEffect(publishHistoryViewport, [publishHistoryViewport]);
  // Returning from a subagent detail slides the (still mounted) timeline back
  // in from the start edge. Adjusting state during render restarts the CSS
  // animation exactly once per open→closed transition.
  const [subagentDetailWasOpen, setSubagentDetailWasOpen] = useState(isSubagentDetailOpen);
  const [returnedFromSubagentDetail, setReturnedFromSubagentDetail] = useState(false);
  if (subagentDetailWasOpen !== isSubagentDetailOpen) {
    setSubagentDetailWasOpen(isSubagentDetailOpen);
    setReturnedFromSubagentDetail(!isSubagentDetailOpen);
  }
  const stickToEndDeadlineMsRef = useRef(0);
  const submitStickScrollEventRepinFrameRef = useRef<number | null>(null);
  const tailFollowItemLayoutRepinFrameRef = useRef<number | null>(null);
  const autoFollowTailRef = useRef(autoFollowTail);
  autoFollowTailRef.current = autoFollowTail;
  const visualizationScrollOwnerRef = useRef<ReturnType<
    typeof createVisualizationTimelineScrollOwner
  > | null>(null);
  const visualizationScrollOwner = useMemo(
    () => ({
      scroll: (deltaY: number, beforeScroll?: () => void) =>
        visualizationScrollOwnerRef.current?.scroll(deltaY, beforeScroll) ?? false,
      preserve: (anchor: HTMLElement, height: number) =>
        visualizationScrollOwnerRef.current?.preserve(anchor, height),
      interrupt: () => visualizationScrollOwnerRef.current?.interrupt(),
      observeScroll: () => visualizationScrollOwnerRef.current?.observeScroll(),
    }),
    [],
  );
  useLayoutEffect(() => {
    // Each committed effect setup owns a fresh lifetime. The committed ref,
    // rather than mutable locals inside a compiler-memoized object, forwards
    // callbacks to only that live owner. StrictMode cleanup never reopens an
    // old instance and scope loss permanently closes the exact prior owner.
    const owner = createVisualizationTimelineScrollOwner({
      readList: () => listRef.current,
      following: () => autoFollowTailRef.current,
    });
    visualizationScrollOwnerRef.current = owner;
    return () => {
      if (visualizationScrollOwnerRef.current === owner) visualizationScrollOwnerRef.current = null;
      owner.close();
    };
  }, [activeThreadId, activeThreadEnvironmentId, listRef]);
  const forcedScrollGenerationRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);
  const touchReviewIntentReportedRef = useRef(false);
  const scrollbarPointerActiveRef = useRef(false);
  const scrollbarReviewIntentReportedRef = useRef(false);
  const scrollbarPointerReleaseFrameRef = useRef<number | null>(null);
  // Selection copy consults the committed live value without recreating a
  // callback per historical message for every chunk.
  const assistantMarkdownCopyTextByMessageId = useMemo(() => {
    // Only parse the selected message on copy. A new stream delta must not
    // reparse directives and Markdown in the entire conversation.
    const values = new Map<string, (live: ChatMessage | null | undefined) => string>();
    for (const row of rows) {
      if (row.kind !== "message" || row.message.role !== "assistant") {
        continue;
      }
      values.set(row.message.id, (live) =>
        prepareChatMessageMarkdownCopyText(
          row.displayMarkdown ??
            (live?.id === row.message.id && live.turnId === row.message.turnId
              ? live.text
              : row.message.text),
          {
            provider: activeProvider,
            cwd: markdownCwd,
            streaming: row.message.streaming,
          },
        ),
      );
    }
    return values;
  }, [activeProvider, markdownCwd, rows]);
  const markdownSelectionCopyStateRef = useRef<{
    format: ChatCopyFormat;
    assistantMarkdownCopyTextByMessageId: typeof assistantMarkdownCopyTextByMessageId;
    live: ChatMessage | null | undefined;
  }>({
    format: chatCopyFormat,
    live: streamingMessage,
    assistantMarkdownCopyTextByMessageId,
  });
  useLayoutEffect(() => {
    markdownSelectionCopyStateRef.current = {
      format: chatCopyFormat,
      live: streamingMessage,
      assistantMarkdownCopyTextByMessageId,
    };
  }, [assistantMarkdownCopyTextByMessageId, chatCopyFormat, streamingMessage]);
  const emitScrollDebugEvent = useCallback(
    (
      reason: string,
      input: {
        readonly state?: TimelineScrollDebugListState | null;
        readonly details?: Record<string, unknown>;
      } = {},
    ) => {
      if (!onDebugScrollEvent) {
        return;
      }
      const nowMs = Date.now();
      onDebugScrollEvent({
        source: "MessagesTimeline",
        reason,
        activeThreadId,
        activeTurnId: activeTurnId ?? null,
        metrics: summarizeTimelineScrollMetrics({
          state: input.state ?? null,
          rowCount: rows.length,
          autoFollowTail,
          stickToEndRevision,
          submitStickDeadlineMs: stickToEndDeadlineMsRef.current,
          nowMs,
        }),
        ...(input.details ? { details: input.details } : {}),
      });
    },
    [
      activeThreadId,
      activeTurnId,
      autoFollowTail,
      onDebugScrollEvent,
      rows.length,
      stickToEndRevision,
    ],
  );
  useEffect(() => {
    const handleDocumentCopy = (event: ClipboardEvent) => {
      const {
        format,
        live,
        assistantMarkdownCopyTextByMessageId: copyTextByMessageId,
      } = markdownSelectionCopyStateRef.current;
      if (!shouldUseMarkdownSelectionCopy(format) || event.defaultPrevented) {
        return;
      }

      const selection = window.getSelection();
      if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) {
        return;
      }

      const range = selection.getRangeAt(0);
      const copyRegion = findAssistantMarkdownCopyRegion(range);
      if (!copyRegion || !timelineElementRef.current?.contains(copyRegion)) {
        return;
      }

      const visibleText = copyRegion.innerText || copyRegion.textContent || "";
      if (!isWholeMessageSelection({ selectedText: selection.toString(), visibleText })) {
        return;
      }

      const messageId = copyRegion.dataset.chatCopyMessageId;
      const markdownText = messageId ? copyTextByMessageId.get(messageId)?.(live) : null;
      if (!markdownText) {
        return;
      }

      event.preventDefault();
      event.clipboardData?.setData("text/plain", markdownText);
      event.clipboardData?.setData("text/markdown", markdownText);
    };

    document.addEventListener("copy", handleDocumentCopy);
    return () => {
      document.removeEventListener("copy", handleDocumentCopy);
    };
  }, []);
  const forceScrollToEnd = useCallback(
    (rowCount = rows.length, reason = "force-scroll-to-end") => {
      if (rowCount <= 0) {
        emitScrollDebugEvent(reason, {
          details: {
            result: "skipped-empty-rows",
            requestedRowCount: rowCount,
          },
        });
        return;
      }
      const list = listRef.current;
      if (!list) {
        emitScrollDebugEvent(reason, {
          details: {
            result: "skipped-missing-list",
            requestedRowCount: rowCount,
          },
        });
        return;
      }
      const state = onDebugScrollEvent ? list.getState?.() : null;
      void list.scrollToEnd?.({ animated: false });
      // The last-row fallback predates the live follow-up footer. Aligning the
      // last message after scrollToEnd would hide that entire footer below the
      // viewport. Only the footer-aware end position is valid for these views.
      if (!scheduledFollowups) {
        void list.scrollToIndex?.({
          index: rowCount - 1,
          animated: false,
          viewPosition: 1,
        });
      }
      emitScrollDebugEvent(reason, {
        state: state ?? null,
        details: {
          result: "requested",
          requestedRowCount: rowCount,
          targetIndex: rowCount - 1,
        },
      });
    },
    [emitScrollDebugEvent, listRef, onDebugScrollEvent, rows.length, scheduledFollowups],
  );
  const cancelTailFollowItemLayoutRepin = useCallback(() => {
    if (tailFollowItemLayoutRepinFrameRef.current === null) {
      return;
    }
    window.cancelAnimationFrame(tailFollowItemLayoutRepinFrameRef.current);
    tailFollowItemLayoutRepinFrameRef.current = null;
  }, []);
  const scheduleTailFollowItemLayoutRepin = useCallback(() => {
    if (!autoFollowTailRef.current || rows.length === 0) {
      return;
    }
    if (tailFollowItemLayoutRepinFrameRef.current !== null) {
      return;
    }

    // LegendList checks its internal `isAtEnd` after recalculating item
    // positions. A live tool/work-log row can grow enough during that same
    // measurement to flip the flag before LegendList's own item-layout follow
    // step runs. Reassert Cafe's explicit follow-mode decision after the
    // measurement frame. Coalescing keeps this O(1) per paint even when many
    // rows settle together after a large provider update.
    tailFollowItemLayoutRepinFrameRef.current = window.requestAnimationFrame(() => {
      tailFollowItemLayoutRepinFrameRef.current = null;
      if (!autoFollowTailRef.current) {
        return;
      }
      forceScrollToEnd(rows.length, "tail-follow-item-layout-repin");
    });
  }, [forceScrollToEnd, rows.length]);
  const bottomObservationFrameRef = useRef<number | null>(null);
  const bottomObserverLifetime = useMemo(
    () =>
      Object.freeze({
        ready: generatedVisualizationAdmissionReady,
        detailOpen: isSubagentDetailOpen,
        hydrating: isThreadHistoryHydrating,
        observe: onObservedBottom,
        scope: visualizationAdmissionScope,
      }),
    [
      generatedVisualizationAdmissionReady,
      isSubagentDetailOpen,
      isThreadHistoryHydrating,
      onObservedBottom,
      visualizationAdmissionScope,
    ],
  );
  const currentBottomObserverLifetime = useRef<object | null>(null);
  useLayoutEffect(() => {
    currentBottomObserverLifetime.current = bottomObserverLifetime;
    return () => {
      if (currentBottomObserverLifetime.current === bottomObserverLifetime) {
        currentBottomObserverLifetime.current = null;
      }
    };
  }, [bottomObserverLifetime]);
  const observePhysicalBottom = useCallback(() => {
    if (
      currentBottomObserverLifetime.current !== bottomObserverLifetime ||
      !bottomObserverLifetime.observe ||
      !bottomObserverLifetime.ready ||
      bottomObserverLifetime.hydrating ||
      bottomObserverLifetime.detailOpen ||
      currentVisualizationAdmissionScope.current !== bottomObserverLifetime.scope
    )
      return;
    // The public list ref exposes the actual owning scroll node. Its geometry
    // cannot be replaced by LegendList's isAtEnd flag: submit pinning reports
    // that flag before native movement, and hidden/unloaded lists are not proof.
    const node = listRef.current?.getScrollableNode?.();
    if (node?.isConnected && isTimelinePhysicallyAtEnd(node)) bottomObserverLifetime.observe();
  }, [bottomObserverLifetime, listRef]);
  const schedulePhysicalBottomObservation = useCallback(() => {
    if (!onObservedBottom || bottomObservationFrameRef.current !== null) return;
    bottomObservationFrameRef.current = window.requestAnimationFrame(() => {
      bottomObservationFrameRef.current = null;
      observePhysicalBottom();
    });
  }, [observePhysicalBottom, onObservedBottom]);
  useEffect(() => {
    // Also covers content shrink/initial restored geometry without requiring a
    // native scroll event. One read per layout, with no polling or scroll write.
    if (rows.length > 0) schedulePhysicalBottomObservation();
    return () => {
      if (bottomObservationFrameRef.current !== null) {
        window.cancelAnimationFrame(bottomObservationFrameRef.current);
        bottomObservationFrameRef.current = null;
      }
    };
  }, [rows.length, schedulePhysicalBottomObservation]);
  const currentMessageObservationFrameRef = useRef<number | null>(null);
  const stickToEndExpiryTimeoutRef = useRef<number | null>(null);
  const observeCurrentMessagePosition = useCallback(() => {
    if (!onCurrentMessageOffscreenBelowChange && !onCurrentMessageTopOffscreenAboveChange) {
      return;
    }
    const state = listRef.current?.getState?.();
    const scroller = listRef.current?.getScrollableNode?.() ?? null;
    const position = state
      ? measureTimelineCurrentMessagePosition(state, { scroller })
      : { offscreenBelow: false, topOffscreenAbove: false };
    if (Date.now() <= stickToEndDeadlineMsRef.current) {
      onCurrentMessageOffscreenBelowChange?.(false);
      onCurrentMessageTopOffscreenAboveChange?.(position.topOffscreenAbove);
      return;
    }
    if (!state) return;
    onCurrentMessageOffscreenBelowChange?.(position.offscreenBelow);
    onCurrentMessageTopOffscreenAboveChange?.(position.topOffscreenAbove);
  }, [listRef, onCurrentMessageOffscreenBelowChange, onCurrentMessageTopOffscreenAboveChange]);
  const observeCurrentMessagePositionRef = useRef(observeCurrentMessagePosition);
  observeCurrentMessagePositionRef.current = observeCurrentMessagePosition;
  const scheduleCurrentMessagePositionObservation = useCallback(() => {
    if (
      (!onCurrentMessageOffscreenBelowChange && !onCurrentMessageTopOffscreenAboveChange) ||
      currentMessageObservationFrameRef.current !== null
    ) {
      return;
    }
    currentMessageObservationFrameRef.current = window.requestAnimationFrame(() => {
      currentMessageObservationFrameRef.current = null;
      observeCurrentMessagePosition();
    });
  }, [
    observeCurrentMessagePosition,
    onCurrentMessageOffscreenBelowChange,
    onCurrentMessageTopOffscreenAboveChange,
  ]);
  useEffect(
    () => () => {
      if (currentMessageObservationFrameRef.current !== null) {
        window.cancelAnimationFrame(currentMessageObservationFrameRef.current);
        currentMessageObservationFrameRef.current = null;
      }
      if (stickToEndExpiryTimeoutRef.current !== null) {
        window.clearTimeout(stickToEndExpiryTimeoutRef.current);
        stickToEndExpiryTimeoutRef.current = null;
      }
    },
    [],
  );
  useEffect(() => {
    if (
      (!onCurrentMessageOffscreenBelowChange && !onCurrentMessageTopOffscreenAboveChange) ||
      !willRenderTimelineList ||
      typeof ResizeObserver === "undefined"
    ) {
      return;
    }
    const scroller = listRef.current?.getScrollableNode?.();
    if (!scroller) {
      return;
    }
    const observer = new ResizeObserver(() => {
      scheduleCurrentMessagePositionObservation();
    });
    observer.observe(scroller);
    return () => {
      observer.disconnect();
    };
  }, [
    listRef,
    onCurrentMessageOffscreenBelowChange,
    onCurrentMessageTopOffscreenAboveChange,
    scheduleCurrentMessagePositionObservation,
    willRenderTimelineList,
  ]);
  const handleItemSizeChanged = useCallback(() => {
    // Footer metrics use this same follow-only path: delayed proposals can
    // grow after the initial scroll settles, but must never move a reader who
    // deliberately scrolled away. Coalescing covers item and footer changes.
    scheduleTailFollowItemLayoutRepin();
    schedulePhysicalBottomObservation();
    scheduleCurrentMessagePositionObservation();
  }, [
    scheduleCurrentMessagePositionObservation,
    schedulePhysicalBottomObservation,
    scheduleTailFollowItemLayoutRepin,
  ]);
  const handleInitialListLoad = useCallback(() => {
    // Only completion from this exact committed list scope may admit generated
    // cards. Old callbacks cannot unset or grant a newer scope. Once complete,
    // streamed rows, theme and height changes never revoke/reset readiness.
    if (currentVisualizationAdmissionScope.current !== visualizationAdmissionScope) {
      emitScrollDebugEvent("initial-list-load-rejected", {
        details: {
          currentPresent: currentVisualizationAdmissionScope.current !== null,
          observedPresent: visualizationAdmissionScope.present,
        },
      });
      return;
    }
    setLoadedVisualizationAdmissionScope(visualizationAdmissionScope);
    historyLoadedScope.current = visualizationAdmissionScope;
    publishHistoryViewport();
    scheduleCurrentMessagePositionObservation();
    // Finite source-free breadcrumb; no transcript or private source bytes.
    emitScrollDebugEvent("initial-list-load", {
      state: onDebugScrollEvent ? (listRef.current?.getState?.() ?? null) : null,
    });
  }, [
    emitScrollDebugEvent,
    listRef,
    onDebugScrollEvent,
    publishHistoryViewport,
    scheduleCurrentMessagePositionObservation,
    visualizationAdmissionScope,
  ]);
  const cancelSubmitStickToEnd = useCallback(() => {
    // Invalidate every already-scheduled initial/submit hard-scroll callback.
    // Clearing only the deadline is insufficient because the animation-frame
    // loop historically did not consult it before issuing scrollToEnd.
    autoFollowTailRef.current = false;
    cancelTailFollowItemLayoutRepin();
    forcedScrollGenerationRef.current += 1;
    stickToEndDeadlineMsRef.current = 0;
    if (submitStickScrollEventRepinFrameRef.current !== null) {
      window.cancelAnimationFrame(submitStickScrollEventRepinFrameRef.current);
      submitStickScrollEventRepinFrameRef.current = null;
    }
    if (stickToEndExpiryTimeoutRef.current !== null) {
      window.clearTimeout(stickToEndExpiryTimeoutRef.current);
      stickToEndExpiryTimeoutRef.current = null;
    }
  }, [cancelTailFollowItemLayoutRepin]);
  useLayoutEffect(() => {
    if (!cancelStickToEndRef) return;
    cancelStickToEndRef.current = cancelSubmitStickToEnd;
    return () => {
      if (cancelStickToEndRef.current === cancelSubmitStickToEnd) {
        cancelStickToEndRef.current = null;
      }
    };
  }, [cancelStickToEndRef, cancelSubmitStickToEnd]);
  const scheduleSubmitStickScrollEventRepin = useCallback(() => {
    if (submitStickScrollEventRepinFrameRef.current !== null) {
      return;
    }
    submitStickScrollEventRepinFrameRef.current = window.requestAnimationFrame(() => {
      submitStickScrollEventRepinFrameRef.current = null;
      if (Date.now() <= stickToEndDeadlineMsRef.current) {
        forceScrollToEnd(rows.length, "submit-stick-scroll-event-repin");
      }
    });
  }, [forceScrollToEnd, rows.length]);
  useEffect(
    () => () => {
      if (submitStickScrollEventRepinFrameRef.current !== null) {
        window.cancelAnimationFrame(submitStickScrollEventRepinFrameRef.current);
        submitStickScrollEventRepinFrameRef.current = null;
      }
      if (scrollbarPointerReleaseFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollbarPointerReleaseFrameRef.current);
        scrollbarPointerReleaseFrameRef.current = null;
      }
      if (tailFollowItemLayoutRepinFrameRef.current !== null) {
        window.cancelAnimationFrame(tailFollowItemLayoutRepinFrameRef.current);
        tailFollowItemLayoutRepinFrameRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    autoFollowTailRef.current = autoFollowTail;
    // A user gesture changes follow mode after its scroll callback. Update the
    // cached flag as well, otherwise a single scroll-away could be remembered
    // as tail-following and jump to the bottom when the tab is reopened.
    if (viewPositionCache && viewPositionKey) {
      const previous = viewPositionCache.get(viewPositionKey);
      if (previous && previous.following !== autoFollowTail) {
        viewPositionCache.set(viewPositionKey, { ...previous, following: autoFollowTail });
      }
    }
    if (!autoFollowTail) {
      cancelSubmitStickToEnd();
    }
  }, [autoFollowTail, cancelSubmitStickToEnd, viewPositionCache, viewPositionKey]);

  const handleUserScrollIntent = useCallback(
    (event?: { readonly type?: string }) => {
      visualizationScrollOwner.interrupt();
      emitScrollDebugEvent("user-scroll-intent", {
        state: onDebugScrollEvent ? (listRef.current?.getState?.() ?? null) : null,
        details: {
          eventType: event?.type ?? "unknown",
        },
      });
      cancelSubmitStickToEnd();
      onUserScrollIntent();
    },
    [
      cancelSubmitStickToEnd,
      emitScrollDebugEvent,
      listRef,
      onDebugScrollEvent,
      onUserScrollIntent,
      visualizationScrollOwner,
    ],
  );

  const handleScroll = useCallback(() => {
    visualizationScrollOwner.observeScroll();
    observePhysicalBottom();
    if (Date.now() <= stickToEndDeadlineMsRef.current) {
      const state = listRef.current?.getState?.() ?? null;
      const scroller = listRef.current?.getScrollableNode?.() ?? null;
      const shouldRepin = state === null || !isTimelineScrolledToEnd(state);
      const topOffscreenAbove = state
        ? measureTimelineCurrentMessagePosition(state, { scroller }).topOffscreenAbove
        : false;
      emitScrollDebugEvent("scroll-event-ignored-during-submit-stick", {
        state: state ?? null,
        details: {
          resolvedIsAtEnd: true,
          repinScheduled: shouldRepin,
        },
      });
      if (shouldRepin) {
        scheduleSubmitStickScrollEventRepin();
      }
      onIsAtEndChange(true);
      onCurrentMessageOffscreenBelowChange?.(false);
      onCurrentMessageTopOffscreenAboveChange?.(topOffscreenAbove);
      return;
    }

    const state = listRef.current?.getState?.();
    if (state) {
      const scroller = listRef.current?.getScrollableNode?.() ?? null;
      const resolvedIsAtEnd = isTimelineScrolledToEnd(state);
      const position = measureTimelineCurrentMessagePosition(state, { scroller });
      if (viewPositionCache && viewPositionKey) {
        rememberTimelineView(
          viewPositionCache,
          viewPositionKey,
          state,
          autoFollowTailRef.current,
          position.offscreenBelow,
          position.topOffscreenAbove,
        );
      }
      if (
        !resolvedIsAtEnd &&
        scrollbarPointerActiveRef.current &&
        !scrollbarReviewIntentReportedRef.current
      ) {
        scrollbarReviewIntentReportedRef.current = true;
        handleUserScrollIntent({ type: "scrollbar" });
      }
      emitScrollDebugEvent("scroll-event", {
        state,
        details: {
          resolvedIsAtEnd,
        },
      });
      onIsAtEndChange(resolvedIsAtEnd);
      onCurrentMessageOffscreenBelowChange?.(position.offscreenBelow);
      onCurrentMessageTopOffscreenAboveChange?.(position.topOffscreenAbove);
    } else {
      emitScrollDebugEvent("scroll-event", {
        details: {
          result: "missing-list-state",
        },
      });
    }
  }, [
    emitScrollDebugEvent,
    handleUserScrollIntent,
    listRef,
    onIsAtEndChange,
    onCurrentMessageOffscreenBelowChange,
    onCurrentMessageTopOffscreenAboveChange,
    observePhysicalBottom,
    scheduleSubmitStickScrollEventRepin,
    viewPositionCache,
    viewPositionKey,
    visualizationScrollOwner,
  ]);
  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      // Even downward input can supersede an outstanding chart-only resize
      // correction, without otherwise changing follow/review policy.
      visualizationScrollOwner.interrupt();
      if (event.deltaY < 0) {
        handleUserScrollIntent(event);
      }
    },
    [handleUserScrollIntent, visualizationScrollOwner],
  );
  const handleVisualizationScrollIntent = useCallback(
    (deltaY: number) => {
      visualizationScrollOwner.interrupt();
      if (deltaY >= 0) return false;
      // This originates from trusted wheel input in the exact visible chart frame. Enter
      // review before applying its scroll, so a queued tail correction cannot
      // race the native gesture. No synthetic DOM event or sibling list is used.
      // The child frame is outside React's parent DOM event boundary. Commit its
      // existing parent review-mode update before the caller performs scrollBy:
      // otherwise React may batch it with a simultaneously growing chart/turn,
      // leaving LegendList's committed maintain-at-end policy active during
      // that measurement. Only this authenticated upward intent is synchronous;
      // ordinary browser wheel/touch and all streaming/follow policies remain.
      return visualizationScrollOwner.scroll(deltaY, () => {
        autoFollowTailRef.current = false;
        cancelTailFollowItemLayoutRepin();
        flushSync(() => handleUserScrollIntent({ type: "inline-chart-wheel" }));
      });
    },
    [cancelTailFollowItemLayoutRepin, handleUserScrollIntent, visualizationScrollOwner],
  );
  const handleTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      visualizationScrollOwner.interrupt();
      touchStartYRef.current = event.touches.item(0)?.clientY ?? null;
      touchReviewIntentReportedRef.current = false;
    },
    [visualizationScrollOwner],
  );
  const handleTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      const startY = touchStartYRef.current;
      const currentY = event.touches.item(0)?.clientY;
      if (
        startY !== null &&
        currentY !== undefined &&
        currentY - startY > 4 &&
        !touchReviewIntentReportedRef.current
      ) {
        touchReviewIntentReportedRef.current = true;
        handleUserScrollIntent(event);
      }
    },
    [handleUserScrollIntent],
  );
  const handleTouchEnd = useCallback(() => {
    touchStartYRef.current = null;
    touchReviewIntentReportedRef.current = false;
  }, []);
  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const bounds = event.currentTarget.getBoundingClientRect();
      const scrollbarIntentPx = 24;
      if (scrollbarPointerReleaseFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollbarPointerReleaseFrameRef.current);
        scrollbarPointerReleaseFrameRef.current = null;
      }
      const scrollbarPointerActive = event.clientX >= bounds.right - scrollbarIntentPx;
      scrollbarPointerActiveRef.current = scrollbarPointerActive;
      scrollbarReviewIntentReportedRef.current = scrollbarPointerActive;
      if (scrollbarPointerActive) {
        handleUserScrollIntent({ type: "scrollbar-pointerdown" });
      }
    },
    [handleUserScrollIntent],
  );
  const handlePointerEnd = useCallback(() => {
    if (scrollbarPointerReleaseFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollbarPointerReleaseFrameRef.current);
    }
    // Native scrollbar track clicks can dispatch their scroll event after the
    // pointer event. Keep the attribution alive for one frame, then clear it.
    scrollbarPointerReleaseFrameRef.current = window.requestAnimationFrame(() => {
      scrollbarPointerReleaseFrameRef.current = null;
      scrollbarPointerActiveRef.current = false;
      scrollbarReviewIntentReportedRef.current = false;
    });
  }, []);
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key))
        visualizationScrollOwner.interrupt();
      if (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey)
      ) {
        emitScrollDebugEvent("user-scroll-intent", {
          state: onDebugScrollEvent ? (listRef.current?.getState?.() ?? null) : null,
          details: {
            eventType: "keydown",
            key: event.key,
          },
        });
        cancelSubmitStickToEnd();
        onUserScrollIntent();
      }
    },
    [
      cancelSubmitStickToEnd,
      emitScrollDebugEvent,
      listRef,
      onDebugScrollEvent,
      onUserScrollIntent,
      visualizationScrollOwner,
    ],
  );

  const previousRowCountRef = useRef(0);
  useEffect(() => {
    const previousRowCount = previousRowCountRef.current;
    previousRowCountRef.current = rows.length;

    if (previousRowCount > 0 || rows.length === 0 || initialViewPosition?.following === false) {
      return;
    }

    onIsAtEndChange(true);
    onCurrentMessageOffscreenBelowChange?.(false);
    if (!initialViewPosition?.currentMessageTopOffscreenAbove) {
      onCurrentMessageTopOffscreenAboveChange?.(false);
    }
    let cancelled = false;
    let attempts = 0;
    const frameIds: number[] = [];
    const forcedScrollGeneration = forcedScrollGenerationRef.current;
    const scheduleScroll = () => {
      const frameId = window.requestAnimationFrame(() => {
        if (cancelled || forcedScrollGeneration !== forcedScrollGenerationRef.current) return;
        attempts += 1;
        forceScrollToEnd(rows.length, "initial-rows-scroll-to-end");
        if (attempts < 3) {
          scheduleScroll();
        }
      });
      frameIds.push(frameId);
    };
    scheduleScroll();
    return () => {
      cancelled = true;
      for (const frameId of frameIds) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [
    forceScrollToEnd,
    onIsAtEndChange,
    onCurrentMessageOffscreenBelowChange,
    onCurrentMessageTopOffscreenAboveChange,
    rows.length,
    initialViewPosition,
  ]);

  useEffect(() => {
    const frameId = window.requestAnimationFrame(() => {
      const state = listRef.current?.getState?.();
      if (state) {
        const scroller = listRef.current?.getScrollableNode?.() ?? null;
        const position = measureTimelineCurrentMessagePosition(state, { scroller });
        if (!displayedRows.length || Date.now() <= stickToEndDeadlineMsRef.current) {
          onIsAtEndChange(true);
          onCurrentMessageOffscreenBelowChange?.(false);
          onCurrentMessageTopOffscreenAboveChange?.(position.topOffscreenAbove);
          return;
        }
        if (isTimelineScrolledToEnd(state)) {
          onIsAtEndChange(true);
        }
        onCurrentMessageOffscreenBelowChange?.(position.offscreenBelow);
        onCurrentMessageTopOffscreenAboveChange?.(position.topOffscreenAbove);
      }
    });

    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [
    listRef,
    onIsAtEndChange,
    onCurrentMessageOffscreenBelowChange,
    onCurrentMessageTopOffscreenAboveChange,
    displayedRows,
  ]);

  const handledStickToEndRevisionRef = useRef(stickToEndRevision);
  useEffect(() => {
    if (stickToEndRevision === handledStickToEndRevisionRef.current || rows.length === 0) {
      return;
    }

    handledStickToEndRevisionRef.current = stickToEndRevision;
    stickToEndDeadlineMsRef.current = Date.now() + TIMELINE_SUBMIT_STICK_TO_END_WINDOW_MS;
    onIsAtEndChange(true);
    onCurrentMessageOffscreenBelowChange?.(false);
    onCurrentMessageTopOffscreenAboveChange?.(false);
    if (stickToEndExpiryTimeoutRef.current !== null) {
      window.clearTimeout(stickToEndExpiryTimeoutRef.current);
      stickToEndExpiryTimeoutRef.current = null;
    }
    stickToEndExpiryTimeoutRef.current = window.setTimeout(() => {
      stickToEndExpiryTimeoutRef.current = null;
      observeCurrentMessagePositionRef.current();
    }, TIMELINE_SUBMIT_STICK_TO_END_WINDOW_MS + 20);

    let cancelled = false;
    let attempts = 0;
    const frameIds: number[] = [];
    const timeoutIds: number[] = [];
    const forcedScrollGeneration = forcedScrollGenerationRef.current;
    const scheduleScroll = () => {
      const frameId = window.requestAnimationFrame(() => {
        if (
          cancelled ||
          forcedScrollGeneration !== forcedScrollGenerationRef.current ||
          Date.now() > stickToEndDeadlineMsRef.current
        ) {
          return;
        }
        attempts += 1;
        forceScrollToEnd(rows.length, "submit-stick-animation-frame");
        if (attempts < TIMELINE_SUBMIT_STICK_TO_END_FRAME_ATTEMPTS) {
          scheduleScroll();
        }
      });
      frameIds.push(frameId);
    };
    const scheduleSettleScroll = (delayMs: number) => {
      const timeoutId = window.setTimeout(() => {
        if (cancelled || Date.now() > stickToEndDeadlineMsRef.current) {
          return;
        }
        forceScrollToEnd(rows.length, `submit-stick-settle-timeout-${delayMs}ms`);
      }, delayMs);
      timeoutIds.push(timeoutId);
    };

    // LegendList can briefly preserve the previous visible row while React is
    // committing a locally submitted message and the working indicator. The
    // submit path already decided that the user was at the bottom, so replay
    // that decision after the new rows exist instead of letting the virtualizer
    // settle at the top of the conversation.
    forceScrollToEnd(rows.length, "submit-stick-immediate");
    scheduleScroll();
    for (const delayMs of TIMELINE_SUBMIT_STICK_TO_END_SETTLE_TIMEOUTS_MS) {
      scheduleSettleScroll(delayMs);
    }

    return () => {
      cancelled = true;
      for (const frameId of frameIds) {
        window.cancelAnimationFrame(frameId);
      }
      for (const timeoutId of timeoutIds) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [
    forceScrollToEnd,
    onIsAtEndChange,
    onCurrentMessageOffscreenBelowChange,
    onCurrentMessageTopOffscreenAboveChange,
    rows.length,
    stickToEndRevision,
  ]);

  useEffect(() => {
    if (displayedRows.length === 0 || Date.now() > stickToEndDeadlineMsRef.current) {
      return;
    }

    let cancelled = false;
    const frameId = window.requestAnimationFrame(() => {
      if (!cancelled && Date.now() <= stickToEndDeadlineMsRef.current) {
        forceScrollToEnd(displayedRows.length, "submit-stick-row-update");
      }
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frameId);
    };
  }, [forceScrollToEnd, displayedRows]);

  const sharedState = useMemo<TimelineRowSharedState>(
    () => ({
      ...(visualizationPane ? { visualizationPane } : {}),
      visualizationRuntimeMode,
      generatedVisualizationAdmissionReady,
      onVisualizationScrollIntent: handleVisualizationScrollIntent,
      onVisualizationLayoutIntent: visualizationScrollOwner.preserve,
      timestampFormat,
      markdownCwd,
      additionalWorkspaceRoots,
      workspaceRoot,
      skills,
      activeThreadId,
      activeThreadEnvironmentId,
      visitWorkTurn,
      expandedWork,
      onHistoricalWorkLogPresenceResolved: recordHistoricalWorkLogPresence,
      primarySummaryKeys,
      activeProvider,
      subagentRuntimeSession,
      onRevertUserMessage,
      failedUserMessageIds,
      onResendUserMessage,
      onEditFailedMessage,
      onDeleteFailedMessage,
      resentMessageIds,
      awaitingDeliveryMessageIds,
      steerReceipts,
      onForkMessage,
      onImageExpand,
      onOpenSubagentDetail: openSubagentDetail,
      onOpenPublicSummary: openPublicSummary,
      ...(onProviderDiagnosticAction ? { onProviderDiagnosticAction } : {}),
      rowEntrances,
    }),
    [
      visualizationPane,
      visualizationRuntimeMode,
      generatedVisualizationAdmissionReady,
      handleVisualizationScrollIntent,
      visualizationScrollOwner,
      timestampFormat,
      markdownCwd,
      additionalWorkspaceRoots,
      workspaceRoot,
      skills,
      activeThreadId,
      activeThreadEnvironmentId,
      visitWorkTurn,
      expandedWork,
      recordHistoricalWorkLogPresence,
      primarySummaryKeys,
      activeProvider,
      subagentRuntimeSession,
      onRevertUserMessage,
      failedUserMessageIds,
      onResendUserMessage,
      onEditFailedMessage,
      onDeleteFailedMessage,
      resentMessageIds,
      awaitingDeliveryMessageIds,
      steerReceipts,
      onForkMessage,
      onImageExpand,
      openSubagentDetail,
      openPublicSummary,
      onProviderDiagnosticAction,
      rowEntrances,
    ],
  );
  const activityState = useMemo<TimelineRowActivityState>(
    () => ({
      isWorking,
      messageResendDisabled:
        messageResendDisabled || isWorking || (activeTurnInProgress && activeTurnId != null),
      failedMessageEditDisabled,
      resendingMessageId,
      messageForkDisabled: messageForkDisabled || activeTurnInProgress,
      isRevertingCheckpoint,
      subagentDetailOpen: isSubagentDetailOpen,
    }),
    [
      activeTurnInProgress,
      activeTurnId,
      isRevertingCheckpoint,
      isSubagentDetailOpen,
      isWorking,
      messageResendDisabled,
      failedMessageEditDisabled,
      resendingMessageId,
      messageForkDisabled,
    ],
  );

  // Stable renderItem — no closure deps. Row components read shared state
  // from TimelineRowCtx, which propagates through LegendList's memo.
  const renderItem = useCallback(
    ({ item }: { item: MessagesTimelineRow }) => (
      <div
        className={cn(
          "mx-auto w-full min-w-0 overflow-x-clip",
          item.kind === "visualization" ? "max-w-none" : "max-w-3xl",
        )}
        data-timeline-root="true"
      >
        <TimelineRowContent row={item} />
      </div>
    ),
    [],
  );

  // Schedule reads are independent of streaming tokens. Keep the footer
  // element stable so a token update does not churn the virtualizer's footer
  // or recreate the shared scheduler subscription. Subagent detail has its own
  // transcript and must not present the parent's schedule as the child's.
  const timelineFooter = useMemo(
    () =>
      scheduledFollowups && !isSubagentDetailOpen ? (
        <div className="mx-auto w-full min-w-0 max-w-3xl" data-timeline-scheduled-followups="true">
          <ScheduledFollowupConversation context={scheduledFollowups} />
          {TIMELINE_LIST_FOOTER}
        </div>
      ) : (
        TIMELINE_LIST_FOOTER
      ),
    [isSubagentDetailOpen, scheduledFollowups],
  );

  if (!willRenderTimelineList && isThreadHistoryHydrating) {
    return <ThreadHistoryLoadingState />;
  }

  if (!willRenderTimelineList) {
    return (
      <div className="flex h-full min-w-0 flex-col overflow-y-auto px-3 sm:px-5 animate-enter-fade">
        <div className="flex min-h-40 flex-1 shrink-0 items-center justify-center">
          <p data-empty-chat-prompt="" className="text-sm text-subtle-foreground">
            {uiText("Send a message to start the conversation.", undefined, undefined, uiLocale)}
          </p>
        </div>
        {timelineFooter}
      </div>
    );
  }

  return (
    // The timeline remounts per chat (keyed by ChatView), so this fade plays
    // once when a chat's content first becomes ready — never on row updates.
    // Opacity only: it cannot disturb LegendList's measurement or anchoring.
    <div
      ref={timelineElementRef}
      className="relative h-full min-h-0 min-w-0 overflow-hidden animate-enter-fade"
    >
      <CafeSecretHistoryCtx value={secretValues}>
        <TimelineRowCtx value={sharedState}>
          <TimelineRowActivityCtx value={activityState}>
            <div
              className={cn(
                "cafe-timeline-bottom-fade h-full min-h-0",
                isSubagentDetailOpen && "pointer-events-none invisible",
                !isSubagentDetailOpen && returnedFromSubagentDetail && "animate-enter-from-start",
              )}
              data-bottom-fade={fadeBottomEdge ? "true" : "false"}
              aria-hidden={isSubagentDetailOpen ? true : undefined}
              inert={isSubagentDetailOpen ? true : undefined}
            >
              <LegendList<MessagesTimelineRow>
                ref={listRef}
                data={displayedRows}
                keyExtractor={keyExtractor}
                renderItem={renderItem}
                estimatedItemSize={90}
                {...resolveInitialTimelinePosition(initialViewPosition, rows)}
                maintainScrollAtEnd={autoFollowTail}
                maintainScrollAtEndThreshold={TIMELINE_MAINTAIN_SCROLL_AT_END_THRESHOLD}
                maintainVisibleContentPosition={
                  autoFollowTail
                    ? TIMELINE_FOLLOW_VISIBLE_CONTENT_POSITION
                    : TIMELINE_REVIEW_VISIBLE_CONTENT_POSITION
                }
                onItemSizeChanged={handleItemSizeChanged}
                onLoad={handleInitialListLoad}
                onViewableItemsChanged={
                  onVisualizationHistoryViewport ? handleHistoryViewableItems : undefined
                }
                {...(scheduledFollowups ? { onMetricsChange: handleItemSizeChanged } : {})}
                onScroll={handleScroll}
                onWheel={handleWheel}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                onTouchCancel={handleTouchEnd}
                onPointerDown={handlePointerDown}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                onKeyDown={handleKeyDown}
                className="cafe-timeline-scroller h-full overflow-x-hidden overscroll-y-contain px-3 sm:px-5"
                ListHeaderComponent={TIMELINE_LIST_HEADER}
                ListFooterComponent={timelineFooter}
              />
            </div>
          </TimelineRowActivityCtx>
        </TimelineRowCtx>
      </CafeSecretHistoryCtx>
      {scrollControl && !isSubagentDetailOpen ? (
        <div
          data-chat-timeline-scroll-slot="true"
          className="pointer-events-none absolute top-2 right-2 z-20"
        >
          {scrollControl}
        </div>
      ) : null}
      {resolvedSelectedSubagent ? (
        <SubagentDetailView
          key={JSON.stringify([
            activeThreadEnvironmentId,
            activeThreadId,
            activeProvider,
            resolvedSelectedSubagent.turnId,
            resolvedSelectedSubagent.workEntry.subagent.id,
            resolvedSelectedSubagent.workEntry.subagent.historyId ?? null,
          ])}
          selection={resolvedSelectedSubagent}
          environmentId={activeThreadEnvironmentId}
          threadId={activeThreadId}
          markdownCwd={markdownCwd}
          additionalWorkspaceRoots={additionalWorkspaceRoots}
          skills={skills}
          backButtonRef={subagentDetailBackButtonRef}
          onBack={closeSubagentDetail}
        />
      ) : null}
      <ProviderSummaryDialog
        open={resolvedSelectedPublicSummary !== null}
        summary={resolvedSelectedPublicSummary}
        onOpenChange={handlePublicSummaryDialogOpenChange}
      />
    </div>
  );
});

/**
 * First-load placeholder for a chat whose history is still arriving. Fast
 * loads show nothing; after ~300ms a bottom-anchored skeleton matching the
 * message layout appears, and a short label only for waits over ~1.5s
 * (docs/style-guide.md §9). The status text is always available to assistive
 * technology.
 */
function ThreadHistoryLoadingState() {
  const uiLocale = useUiLocale();

  const showSkeleton = useDelayedFlag(true, { delayMs: 300, minVisibleMs: 0 });
  const showLabel = useDelayedFlag(true, { delayMs: 1_500, minVisibleMs: 0 });
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-thread-history-loading="true"
      className="flex h-full min-h-0 flex-col justify-end overflow-hidden px-3 pb-4 sm:px-5"
    >
      {showSkeleton ? (
        <div
          aria-hidden="true"
          className="mx-auto w-full min-w-0 max-w-3xl space-y-4 animate-enter-fade"
          data-thread-history-skeleton="true"
        >
          <div className="flex justify-end">
            <Skeleton className="h-11 w-2/5 rounded-2xl rounded-br-sm" />
          </div>
          <div className="space-y-2 px-1">
            <Skeleton className="h-3 w-11/12" />
            <Skeleton className="h-3 w-4/5" />
            <Skeleton className="h-3 w-3/5" />
          </div>
          <div className="flex justify-end">
            <Skeleton className="h-9 w-1/3 rounded-2xl rounded-br-sm" />
          </div>
        </div>
      ) : null}
      <p
        className={
          showLabel
            ? "mx-auto mt-3 w-full max-w-3xl text-center text-2xs text-subtle-foreground animate-enter-fade"
            : "sr-only"
        }
      >
        {uiText("Loading conversation…", undefined, undefined, uiLocale)}
      </p>
    </div>
  );
}

function keyExtractor(item: MessagesTimelineRow) {
  return item.id;
}

function isNodeInsideElement(node: Node, element: HTMLElement): boolean {
  if (node === element) {
    return true;
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    return element.contains(node);
  }
  return node.parentElement != null && element.contains(node.parentElement);
}

function closestElementFromNode(node: Node): Element | null {
  if (node.nodeType === Node.ELEMENT_NODE) {
    return node as Element;
  }
  return node.parentElement;
}

function findAssistantMarkdownCopyRegion(range: Range): HTMLElement | null {
  const startRegion = closestElementFromNode(range.startContainer)?.closest<HTMLElement>(
    '[data-chat-copy-region="assistant"]',
  );
  const endRegion = closestElementFromNode(range.endContainer)?.closest<HTMLElement>(
    '[data-chat-copy-region="assistant"]',
  );

  if (!startRegion || startRegion !== endRegion) {
    return null;
  }

  if (
    !isNodeInsideElement(range.startContainer, startRegion) ||
    !isNodeInsideElement(range.endContainer, startRegion)
  ) {
    return null;
  }

  return startRegion;
}

// ---------------------------------------------------------------------------
// TimelineRowContent — the actual row component
// ---------------------------------------------------------------------------

type TimelineWorkEntry = Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"][number];
type TimelineRow = MessagesTimelineRow;

type AssistantMessageContextMenuAction = "copy-link" | "copy-message" | "fork";
type UserMessageContextMenuAction = "copy-message" | "revert" | "fork";

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && selection.toString().trim().length > 0;
}

const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const entering = useTimelineRowEntrance(row.id);
  const { visitWorkTurn, activeThreadEnvironmentId, activeThreadId } = use(TimelineRowCtx);
  const anchorTurn = workAnchorTurnId(row);
  // Only mounted turns need count/preview metadata. Virtualized rows do not hydrate command payloads.
  useEffect(() => {
    if (anchorTurn) visitWorkTurn(anchorTurn);
  }, [anchorTurn, visitWorkTurn]);
  return (
    <div
      className={cn(
        row.kind === "provider-summary" ||
          (row.kind === "message" && row.message.role === "assistant")
          ? "pb-4 [@media(hover:hover)]:pb-8"
          : row.kind === "message" && row.message.role === "user"
            ? "pb-4 [@media(hover:hover)]:pb-5"
            : "pb-4",
        row.kind === "message" && row.message.role === "assistant" ? "group/assistant" : null,
        // Translate on the row's own content never changes the size LegendList
        // measures on its container.
        entering && "animate-enter-rise",
      )}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-message-id={row.kind === "message" ? row.message.id : undefined}
      data-message-role={row.kind === "message" ? row.message.role : undefined}
    >
      {row.kind === "work" ? (
        <WorkGroupSection
          key={JSON.stringify([activeThreadEnvironmentId, activeThreadId, row.id])}
          row={row}
        />
      ) : null}
      {row.kind === "historical-work" ? (
        row.summary.before ? (
          <EarlierWorkLogSection row={row} />
        ) : (
          <HistoricalWorkLogSection row={row} />
        )
      ) : null}
      {row.kind === "completion-divider" ? (
        <AssistantCompletionDivider completionSummary={row.completionSummary} />
      ) : null}
      {row.kind === "message" && row.message.role === "user" ? <UserTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "assistant" ? (
        <AssistantTimelineRow row={row} />
      ) : null}
      {row.kind === "provider-summary" ? <ProviderSummaryTimelineRow row={row} /> : null}
      {row.kind === "question-resolution" ? <QuestionResolutionTimelineRow row={row} /> : null}
      {row.kind === "subagent-limit-warning" ? <SubagentLimitWarningTimelineRow row={row} /> : null}
      {row.kind === "proposed-plan" ? <ProposedPlanTimelineRow row={row} /> : null}
      {row.kind === "visualization" ? <VisualizationTimelineRow row={row} /> : null}
      {row.kind === "response-failure" ? <ResponseFailureTimelineRow row={row} /> : null}
      {row.kind === "working" ? <WorkingTimelineRow row={row} /> : null}
    </div>
  );
});

/**
 * An unconfirmed optional override must be visible without opening Work Log.
 * Only the validated requested number enters fixed Cafe copy. This notice
 * deliberately says nothing about a native default, adopted cap or retry.
 */
function SubagentLimitWarningTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "subagent-limit-warning" }>;
}) {
  const uiLocale = useUiLocale();
  return (
    <section
      role="note"
      className="flex items-start gap-2 rounded-lg border border-border-subtle bg-card px-3 py-2 text-sm text-muted-foreground"
      data-primary-subagent-limit-warning="true"
    >
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p>
        {uiText(
          "Requested subagent limit: {limit}. This override was not applied because support could not be confirmed. The chat continues with the current provider policy. Your saved preference is unchanged.",
          { limit: uiFormatNumber(row.requestedLimit, undefined, uiLocale) },
          undefined,
          uiLocale,
        )}
      </p>
    </section>
  );
}

/**
 * MCP completion belongs in the primary conversation even while every Work
 * Log stays collapsed. Fixed copy identifies the actor and disposition without
 * impersonating the assistant. A v2 receipt shows the exact submitted question
 * and response as inert React text, including whitespace and literal markup.
 */
function QuestionResolutionTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "question-resolution" }>;
}) {
  const uiLocale = useUiLocale();
  const count = uiFormatNumber(row.questionCount, undefined, uiLocale);
  let text: string;
  switch (row.action) {
    case "answered":
      text =
        row.questionCount === 1
          ? uiText("Question answered via MCP.", undefined, undefined, uiLocale)
          : uiText("{count} questions answered via MCP.", { count }, undefined, uiLocale);
      break;
    case "skipped":
      text =
        row.questionCount === 1
          ? uiText("Question skipped via MCP.", undefined, undefined, uiLocale)
          : uiText("{count} questions skipped via MCP.", { count }, undefined, uiLocale);
      break;
    case "cleared":
      text =
        row.questionCount === 1
          ? uiText("Question cleared via MCP.", undefined, undefined, uiLocale)
          : uiText("{count} questions cleared via MCP.", { count }, undefined, uiLocale);
      break;
  }
  return (
    <section className="space-y-3 px-1 py-1 text-sm" data-primary-question-resolution="true">
      <p className="flex items-center gap-2 text-muted-foreground">
        <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
        <span>{text}</span>
      </p>
      {row.items?.map((item) => (
        <dl key={item.question.id} className="space-y-1 border-l-2 border-border pl-3">
          <dt className="font-medium">
            {item.question.header || uiText("Question", undefined, undefined, uiLocale)}
          </dt>
          <dd className="whitespace-pre-wrap break-words">{item.question.question}</dd>
          <dt className="font-medium text-muted-foreground">
            {uiText("Answer", undefined, undefined, uiLocale)}
          </dt>
          <dd className="whitespace-pre-wrap break-words">
            {"answer" in item ? (
              typeof item.answer === "string" ? (
                item.answer
              ) : (
                <ul className="list-inside list-disc space-y-1">
                  {item.answer.map((answer, index) => (
                    <li key={index}>{answer}</li>
                  ))}
                </ul>
              )
            ) : item.disposition === "skipped" ? (
              uiText("Skipped via MCP.", undefined, undefined, uiLocale)
            ) : (
              uiText("Cleared via MCP.", undefined, undefined, uiLocale)
            )}
          </dd>
        </dl>
      ))}
    </section>
  );
}

/**
 * Explicitly public Claude text is ordinary conversation prose. It retains its
 * own operation identity instead of borrowing a canonical message's fork,
 * checkpoint, attachment or root-completion authority. The normal Markdown
 * renderer still owns sanitization, links and streaming presentation.
 */
function ProviderSummaryTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "provider-summary" }>;
}) {
  const uiLocale = useUiLocale();
  const ctx = use(TimelineRowCtx);
  return (
    <div
      className="relative min-w-0 px-1 py-0.5"
      data-provider-public-summary={row.summary.provider}
      data-primary-provider-summary="true"
    >
      <ChatMarkdown
        text={row.summary.text}
        cwd={ctx.markdownCwd}
        additionalWorkspaceRoots={ctx.additionalWorkspaceRoots}
        isStreaming={row.summary.status === "inProgress"}
        normalizeCodexCitations={false}
        skills={ctx.skills}
      />
      {row.summary.status !== "completed" ? (
        <p className="mt-1 text-2xs text-subtle-foreground">
          {row.summary.status === "failed"
            ? uiText("Partial", undefined, undefined, uiLocale)
            : uiText("Updating…", undefined, undefined, uiLocale)}
        </p>
      ) : null}
      {row.summary.truncated ? (
        <p className="mt-1 text-2xs text-subtle-foreground">
          {uiText("Summary truncated to the retained preview.", undefined, undefined, uiLocale)}
        </p>
      ) : null}
    </div>
  );
}

function VisualizationTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "visualization" }>;
}) {
  const ctx = use(TimelineRowCtx);
  return ctx.activeThreadId ? (
    <VisualizationCard
      environmentId={ctx.activeThreadEnvironmentId}
      threadId={ctx.activeThreadId}
      entry={row.visualization}
      timestampFormat={ctx.timestampFormat}
      {...(ctx.visualizationPane ? { pane: ctx.visualizationPane } : {})}
      onScrollIntent={ctx.onVisualizationScrollIntent}
      onLayoutIntent={ctx.onVisualizationLayoutIntent}
      generatedAdmissionReady={ctx.generatedVisualizationAdmissionReady}
      runtimeMode={ctx.visualizationRuntimeMode}
    />
  ) : null;
}

function UserTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const uiLocale = useUiLocale();
  const isTouchDevice = useHasOnScreenKeyboard();

  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const secretValues = use(CafeSecretHistoryCtx);
  const displayText = cafeSecretHistoryText(row.message.text, secretValues);
  const failed = ctx.failedUserMessageIds?.has(row.message.id) === true;
  // Not (yet) part of the conversation the agent sees: unsent, unconfirmed,
  // being retried or still held in the follow-up queue.
  const undelivered =
    failed ||
    row.message.sendRetrying === true ||
    ctx.awaitingDeliveryMessageIds?.has(row.message.id) === true;
  const userImages =
    row.message.attachments?.filter((attachment) => attachment.type === "image") ?? [];
  const userFiles =
    row.message.attachments?.filter((attachment) => attachment.type === "file") ?? [];
  const copyText = displayText.trim().length > 0 ? displayText : null;
  const canRevertAgentWork = typeof row.revertTurnCount === "number";
  const canForkUserMessage =
    ctx.activeProvider === "claudeAgent" &&
    Boolean(ctx.onForkMessage) &&
    !activity.messageForkDisabled &&
    !activity.isWorking &&
    !activity.isRevertingCheckpoint &&
    !row.message.streaming;
  const [userContextCopied, setUserContextCopied] = useState(false);
  useEffect(() => {
    if (!userContextCopied) return;
    const timer = window.setTimeout(() => setUserContextCopied(false), 1_200);
    return () => window.clearTimeout(timer);
  }, [userContextCopied]);

  const userLongPressHandlers = useLongPress({
    enabled: isTouchDevice,
    delayMs: 500,
    onLongPress: (position) => {
      if (hasActiveTextSelection()) {
        return;
      }
      const localApi = readLocalApi();
      if (!localApi) {
        return;
      }
      const items: Array<{ id: UserMessageContextMenuAction; label: string }> = [];
      if (copyText) {
        items.push({
          id: "copy-message",
          label: uiText("Copy message", undefined, undefined, uiLocale),
        });
      }
      if (canForkUserMessage) {
        items.push({
          id: "fork",
          label: uiText("Fork from this message", undefined, undefined, uiLocale),
        });
      }
      if (canRevertAgentWork && !activity.isRevertingCheckpoint && !activity.isWorking) {
        items.push({
          id: "revert",
          label: uiText("Revert to this message", undefined, undefined, uiLocale),
        });
      }
      if (items.length === 0) {
        return;
      }
      void localApi.contextMenu
        .show<UserMessageContextMenuAction>(items, position)
        .then(async (clicked) => {
          if (clicked === "copy-message" && copyText) {
            try {
              await copyTextToClipboard(copyText);
              setUserContextCopied(true);
            } catch (error) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: uiText("Unable to copy message", undefined, undefined, uiLocale),
                  description:
                    error instanceof Error
                      ? error.message
                      : uiText("Clipboard write failed.", undefined, undefined, uiLocale),
                }),
              );
            }
          } else if (clicked === "fork") {
            ctx.onForkMessage?.(row.message.id);
          } else if (clicked === "revert") {
            ctx.onRevertUserMessage(row.message.id);
          }
        });
    },
  });

  return (
    <div className="flex flex-col items-end gap-1.5">
      <div
        className={cn(
          "group relative max-w-[80%] rounded-2xl rounded-br-sm border border-border bg-secondary px-4 py-3",
          undelivered && "border-dashed",
        )}
        data-user-message=""
        data-message-send-failed={failed || undefined}
        data-message-undelivered={undelivered || undefined}
        onTouchStart={userLongPressHandlers.onTouchStart}
        onTouchMove={userLongPressHandlers.onTouchMove}
        onTouchEnd={userLongPressHandlers.onTouchEnd}
        onTouchCancel={userLongPressHandlers.onTouchCancel}
        onClickCapture={userLongPressHandlers.onClickCapture}
      >
        <VisualLayers target="sentMessage" />
        {userImages.length > 0 && (
          <div className="mb-2 grid max-w-[420px] grid-cols-2 gap-2">
            {userImages.map((image) => (
              <div
                key={image.id}
                data-user-message-image=""
                className="overflow-hidden rounded-lg border border-border-subtle bg-muted"
              >
                {image.previewUrl ? (
                  <button
                    type="button"
                    className="block w-full cursor-zoom-in"
                    aria-label={uiText(
                      "Preview {value0}",
                      { value0: image.name },
                      undefined,
                      uiLocale,
                    )}
                    onClick={() => {
                      const preview = buildExpandedImagePreview(userImages, image.id);
                      if (!preview) return;
                      ctx.onImageExpand(preview);
                    }}
                  >
                    <TimelineUserImage src={image.previewUrl} alt={image.name} />
                  </button>
                ) : (
                  <div className="flex aspect-[4/3] items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground">
                    {image.name}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {userFiles.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {userFiles.map((attachment) => (
              <FileAttachmentPill
                key={attachment.id}
                attachment={attachment}
                environmentId={ctx.activeThreadEnvironmentId}
              />
            ))}
          </div>
        ) : null}
        <CollapsibleUserMessageBody
          text={displayText}
          skills={ctx.skills}
          footer={
            <>
              <div className={USER_MESSAGE_META_REVEAL_CLASS_NAME}>
                {copyText && <MessageCopyButton text={copyText} />}
                {canRevertAgentWork && <RevertUserMessageButton messageId={row.message.id} />}
                {!row.message.streaming && <ForkMessageButton messageId={row.message.id} />}
                {userContextCopied ? (
                  <span
                    role="status"
                    className="text-2xs text-subtle-foreground animate-enter-fade"
                  >
                    {uiText("Copied", undefined, undefined, uiLocale)}
                  </span>
                ) : null}
              </div>
              <p
                className={cn(
                  "text-right text-2xs text-subtle-foreground tabular-nums",
                  USER_MESSAGE_META_REVEAL_CLASS_NAME,
                )}
                data-message-meta="true"
              >
                {formatTimestamp(row.message.createdAt, ctx.timestampFormat)}
              </p>
            </>
          }
        />
      </div>
      <UserMessageDeliveryStatus message={row.message} failed={failed} />
    </div>
  );
}

type DeliveryStatusTone = "error" | "attention" | "muted";

const DELIVERY_STATUS_TONE_CLASS: Record<DeliveryStatusTone, string> = {
  error: "text-status-error-foreground",
  attention: "text-status-attention-foreground",
  muted: "text-muted-foreground",
};

/**
 * One line for a steer receipt or a message still awaiting delivery. It is the
 * only place a direct send failure is reported: no toast, banner or restored
 * draft repeats it. Every state keeps fixed Cafe copy; provider prose never
 * appears here.
 */
function UserMessageDeliveryStatus({ message, failed }: { message: ChatMessage; failed: boolean }) {
  const uiLocale = useUiLocale();
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const resending = activity.resendingMessageId === message.id;
  const local = message.sendFailed === true || message.sendUncertain === true;
  const retry = ctx.onResendUserMessage;
  const receipt = ctx.steerReceipts?.get(message.id);

  let visibleReceipt: SteerMessageReceipt | undefined;
  let receiptTime: string | undefined;
  let tone: DeliveryStatusTone;
  let icon: ReactNode;
  let label: string;
  let detail: string | null = null;
  let actions: ReactNode = null;
  const deleteAction =
    local && ctx.onDeleteFailedMessage ? (
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        className="text-muted-foreground hover:text-destructive-foreground"
        aria-label={uiText("Delete", undefined, undefined, uiLocale)}
        onClick={() => ctx.onDeleteFailedMessage?.(message.id)}
      >
        <Trash2Icon />
      </Button>
    ) : null;

  if (resending || message.sendRetrying === true) {
    tone = "muted";
    icon = (
      <Spin className="size-3.5 motion-reduce:animate-none">
        <RotateCcwIcon />
      </Spin>
    );
    label = uiText("Sending…", undefined, undefined, uiLocale);
  } else if (message.sendUncertain === true) {
    // The connection dropped after dispatch. The server may have the message,
    // so this never invites a silent resend; a saved copy with this id
    // replaces the row if it did arrive.
    tone = "attention";
    icon = <CircleHelpIcon />;
    label = uiText("May not have arrived", undefined, undefined, uiLocale);
    detail = uiText("Check for a reply before sending it again.", undefined, undefined, uiLocale);
    actions = (
      <>
        {retry ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={activity.messageResendDisabled}
            onClick={() => retry(message.id)}
          >
            <RotateCcwIcon />
            {uiText("Send again", undefined, undefined, uiLocale)}
          </Button>
        ) : null}
        {deleteAction}
      </>
    );
  } else if (failed && ctx.resentMessageIds?.has(message.id)) {
    tone = "muted";
    icon = <CircleAlertIcon />;
    label = uiText("Not sent", undefined, undefined, uiLocale);
    detail = uiText("Sent again below", undefined, undefined, uiLocale);
  } else if (failed) {
    tone = "error";
    icon = <CircleAlertIcon />;
    label = uiText("Not sent", undefined, undefined, uiLocale);
    const attempts = message.sendAttempts ?? 1;
    detail =
      [
        message.sendFailureReason ?? null,
        attempts > 1
          ? uiText(
              "{count, plural, one {# attempt} other {# attempts}}",
              { count: attempts },
              undefined,
              uiLocale,
            )
          : null,
      ]
        .filter((part): part is string => part !== null && part.length > 0)
        .join(" · ") || null;
    actions = (
      <>
        {retry ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={activity.messageResendDisabled}
            onClick={() => retry(message.id)}
          >
            <RotateCcwIcon />
            {uiText("Retry", undefined, undefined, uiLocale)}
          </Button>
        ) : null}
        {message.sendFailed === true && ctx.onEditFailedMessage ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="text-muted-foreground"
            disabled={activity.failedMessageEditDisabled}
            title={
              activity.failedMessageEditDisabled
                ? uiText(
                    "Empty the message box to edit this message.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : undefined
            }
            onClick={() => ctx.onEditFailedMessage?.(message.id)}
          >
            <PencilIcon />
            {uiText("Edit", undefined, undefined, uiLocale)}
          </Button>
        ) : null}
        {deleteAction}
      </>
    );
  } else if (ctx.awaitingDeliveryMessageIds?.has(message.id)) {
    tone = "muted";
    icon = <ClockIcon />;
    label = uiText("Waiting to be delivered", undefined, undefined, uiLocale);
  } else if (receipt) {
    visibleReceipt = receipt;
    tone = "muted";
    icon = <CheckIcon />;
    switch (receipt.phase) {
      case "picked-up":
        icon = <CheckCheckIcon />;
        label =
          receipt.provider === "claudeAgent"
            ? uiText("Picked up by Claude", undefined, undefined, uiLocale)
            : uiText("Picked up by Codex", undefined, undefined, uiLocale);
        break;
      case "submitted":
        label =
          receipt.provider === "gemini"
            ? uiText("Submitted to Gemini", undefined, undefined, uiLocale)
            : receipt.provider === "muse"
              ? uiText("Submitted to Muse Code", undefined, undefined, uiLocale)
              : uiText("Submitted to Codex", undefined, undefined, uiLocale);
        break;
      case "completed":
        label = uiText("Gemini request finished", undefined, undefined, uiLocale);
        break;
      case "declined":
      case "cancelled":
      case "unconfirmed":
        icon = <CircleHelpIcon />;
        tone = "attention";
        if (receipt.provider === "muse") {
          label =
            receipt.phase === "cancelled"
              ? uiText("Cancelled", undefined, undefined, uiLocale)
              : uiText("Muse Code delivery unconfirmed", undefined, undefined, uiLocale);
          break;
        }
        label =
          receipt.phase === "declined"
            ? uiText("Gemini declined this steer", undefined, undefined, uiLocale)
            : receipt.phase === "cancelled"
              ? uiText("Gemini request cancelled", undefined, undefined, uiLocale)
              : uiText("Gemini delivery unconfirmed", undefined, undefined, uiLocale);
        break;
    }
    if (Number.isFinite(Date.parse(receipt.observedAt))) {
      receiptTime = formatTimestamp(receipt.observedAt, ctx.timestampFormat);
    }
    // Gemini can keep one turn open for many requests. Show when this
    // specific request changed status, even if the turn began hours earlier.
    if (receipt.provider === "gemini") {
      detail = receiptTime ?? null;
    } else if (receipt.turnStartedAt && Number.isFinite(Date.parse(receipt.turnStartedAt))) {
      const time = formatTimestamp(receipt.turnStartedAt, ctx.timestampFormat);
      detail = receipt.nextTurn
        ? uiText("New turn at {time}", { time }, undefined, uiLocale)
        : uiText("Turn at {time}", { time }, undefined, uiLocale);
    } else if (receipt.nextTurn) {
      detail = uiText("New turn", undefined, undefined, uiLocale);
    }
  } else {
    return null;
  }

  return (
    <div
      className="flex max-w-[80%] flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs"
      data-message-delivery-status={tone}
      data-steer-receipt={visibleReceipt?.phase}
      title={
        receiptTime
          ? uiText("Updated at {time}", { time: receiptTime }, undefined, uiLocale)
          : undefined
      }
    >
      <span
        role="status"
        className={cn("inline-flex min-w-0 items-center gap-1.5", DELIVERY_STATUS_TONE_CLASS[tone])}
      >
        <span className="inline-flex size-3.5 shrink-0 [&_svg]:size-3.5" aria-hidden="true">
          {icon}
        </span>
        <span className="font-medium">{label}</span>
        {detail ? <span className="text-muted-foreground">· {detail}</span> : null}
      </span>
      {actions ? <span className="flex items-center gap-0.5">{actions}</span> : null}
    </div>
  );
}

/**
 * A delivered message whose provider turn ended in error. The message itself
 * is not marked unsent. A Claude block uses this same row with its public
 * reason key and no resend action. Private details stay in the work log.
 */
function ResponseFailureTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "response-failure" }>;
}) {
  const uiLocale = useUiLocale();
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const resending = activity.resendingMessageId === row.userMessageId;
  const resent = ctx.resentMessageIds?.has(row.userMessageId) === true;
  const provider =
    row.provider === "axiom"
      ? "Axiom"
      : row.provider && Object.hasOwn(PROVIDER_DISPLAY_NAMES, row.provider)
        ? PROVIDER_DISPLAY_NAMES[row.provider]
        : undefined;
  const blocked = row.claudeRefusalKey !== undefined;
  const retry = blocked ? undefined : ctx.onResendUserMessage;
  return (
    <div
      className="flex flex-wrap items-start gap-x-2.5 gap-y-2 rounded-xl border border-status-error/30 bg-status-error/5 px-3 py-2.5 text-sm"
      data-response-failure-turn-id={row.turnId}
    >
      <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-error" />
      {blocked ? (
        <div
          className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 font-medium"
          role="status"
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {providerDiagnosticCategoryPresentation("usage-policy", uiLocale).title}
          </span>{" "}
          {row.claudeRefusalKey ? (
            <code className="min-w-0 font-mono text-xs text-status-error-foreground [overflow-wrap:anywhere]">
              [{row.claudeRefusalKey}]
            </code>
          ) : null}
        </div>
      ) : (
        <div className="min-w-0 flex-1">
          <div className="font-medium" role="status">
            {provider
              ? uiText("{provider} stopped before finishing", { provider }, undefined, uiLocale)
              : uiText("The agent stopped before finishing", undefined, undefined, uiLocale)}
          </div>
          <div className="text-muted-foreground text-xs">
            {resent
              ? uiText("Sent again below", undefined, undefined, uiLocale)
              : uiText(
                  "Retry sends your message again. Work already done is kept.",
                  undefined,
                  undefined,
                  uiLocale,
                )}
          </div>
        </div>
      )}
      {retry && !resent ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={activity.messageResendDisabled || resending}
          aria-busy={resending}
          onClick={() => retry(row.userMessageId)}
        >
          <Spin active={resending} className="size-3.5 motion-reduce:animate-none">
            <RotateCcwIcon />
          </Spin>
          {resending
            ? uiText("Sending…", undefined, undefined, uiLocale)
            : uiText("Retry", undefined, undefined, uiLocale)}
        </Button>
      ) : null}
    </div>
  );
}

// Message metadata and actions appear on hover or keyboard focus within the
// message. Devices without hover (touch) keep them visible, matching the
// existing fork button.
const USER_MESSAGE_META_REVEAL_CLASS_NAME =
  "flex items-center gap-1.5 opacity-0 transition-opacity duration-(--duration-fast) focus-within:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";
const ASSISTANT_MESSAGE_META_REVEAL_CLASS_NAME =
  "opacity-0 transition-opacity duration-(--duration-fast) focus-within:opacity-100 group-hover/assistant:opacity-100 group-focus-within/assistant:opacity-100 [@media(hover:none)]:opacity-100";
const MESSAGE_ACTION_BUTTON_CLASS_NAME =
  "border-border-subtle bg-transparent text-subtle-foreground shadow-none hover:border-border hover:bg-accent hover:text-foreground max-md:min-h-9 max-md:min-w-9";

// Chat image previews are reserved at a fixed 4:3 box (attachments carry no
// pixel size), filled once loaded, and fade in only on their first load in
// this session so virtualized re-mounts of an already-seen image stay still.
const LOADED_TIMELINE_IMAGE_SRCS = new Set<string>();
const LOADED_TIMELINE_IMAGE_SRC_LIMIT = 256;

function rememberLoadedTimelineImage(src: string): void {
  LOADED_TIMELINE_IMAGE_SRCS.delete(src);
  LOADED_TIMELINE_IMAGE_SRCS.add(src);
  if (LOADED_TIMELINE_IMAGE_SRCS.size > LOADED_TIMELINE_IMAGE_SRC_LIMIT) {
    const oldest = LOADED_TIMELINE_IMAGE_SRCS.values().next().value;
    if (oldest !== undefined) LOADED_TIMELINE_IMAGE_SRCS.delete(oldest);
  }
}

function TimelineUserImage({ src, alt }: { src: string; alt: string }) {
  const uiLocale = useUiLocale();
  const [loaded, setLoaded] = useState(() => LOADED_TIMELINE_IMAGE_SRCS.has(src));
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const resolved = useRelayImageResource(src, { maxBytes: CHAT_IMAGE_MAX_BYTES });

  if (resolved.failed || failedSrc === src) {
    return (
      <div className="flex aspect-[4/3] w-full items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground">
        {alt || uiText("Image unavailable", undefined, undefined, uiLocale)}
      </div>
    );
  }

  if (!resolved.src) {
    return (
      <div
        role="img"
        aria-label={alt}
        className="flex aspect-[4/3] w-full items-center justify-center bg-muted/40 px-2 py-3 text-center text-2xs text-muted-foreground"
      />
    );
  }

  return (
    <img
      src={resolved.src}
      alt={alt}
      onLoad={() => {
        rememberLoadedTimelineImage(src);
        setLoaded(true);
      }}
      onError={() => {
        setFailedSrc(src);
        setLoaded(true);
      }}
      className={cn(
        "block aspect-[4/3] w-full object-cover transition-opacity duration-(--duration-base) ease-out",
        loaded ? "opacity-100" : "opacity-0",
      )}
    />
  );
}

function RevertUserMessageButton({ messageId }: { messageId: MessageId }) {
  const uiLocale = useUiLocale();

  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);

  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      className="max-md:min-h-9 max-md:min-w-9"
      disabled={activity.isRevertingCheckpoint || activity.isWorking}
      onClick={() => ctx.onRevertUserMessage(messageId)}
      title={uiText("Revert to this message", undefined, undefined, uiLocale)}
    >
      <Undo2Icon className="size-3" />
    </Button>
  );
}

function ForkMessageButton({ messageId }: { messageId: MessageId }) {
  const uiLocale = useUiLocale();

  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  if (
    ctx.activeProvider !== "claudeAgent" ||
    !ctx.onForkMessage ||
    activity.messageForkDisabled ||
    activity.isWorking ||
    activity.isRevertingCheckpoint
  )
    return null;
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="outline"
      aria-label={uiText("Fork from this message", undefined, undefined, uiLocale)}
      title={uiText("Fork from this message", undefined, undefined, uiLocale)}
      className={cn(
        MESSAGE_ACTION_BUTTON_CLASS_NAME,
        "opacity-0 transition-[opacity,color,background-color,border-color] duration-(--duration-fast) focus-visible:opacity-100 group-hover:opacity-100 group-hover/assistant:opacity-100 [@media(hover:none)]:opacity-100",
      )}
      onClick={() => ctx.onForkMessage?.(messageId)}
    >
      <GitForkIcon className="size-3" />
    </Button>
  );
}

function useSmoothedAssistantText(messageId: MessageId, sourceText: string) {
  const [display, setDisplay] = useState({ messageId, text: sourceText });
  const target = useRef({ messageId, text: sourceText });
  const frame = useRef<number | null>(null);
  const shown = useRef(sourceText);

  useLayoutEffect(() => {
    const previous = target.current;
    target.current = { messageId, text: sourceText };
    const publish = (text: string) => {
      shown.current = text;
      setDisplay({ messageId, text });
    };
    const stop = () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };

    const sameWriter = previous.messageId === messageId;
    // Test the whole prefix only for a real burst or a retargeted animation.
    // Tiny appends should not compare the full reply on every token.
    const animating = frame.current !== null;
    if (sameWriter && animating && sourceText.startsWith(previous.text)) return;
    if (sameWriter && !animating && sourceText === shown.current) return;

    if (
      !sameWriter ||
      animating ||
      !shouldAnimateAppend(shown.current, sourceText) ||
      document.hidden ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      stop();
      publish(sourceText);
      return;
    }

    // A new chunk only retargets the current animation. Never reset its
    // deadline or accumulate timers when the provider outruns the display.
    let lastPaint = performance.now();
    const deadline = lastPaint + TYPING_BURST_MS;
    const paint = (now: number) => {
      if (now - lastPaint >= 24 || now >= deadline) {
        const text = advanceTyping(
          target.current.text,
          shown.current.length,
          now - lastPaint,
          deadline - lastPaint,
        );
        lastPaint = now;
        publish(text);
        if (text === target.current.text) {
          frame.current = null;
          return;
        }
      }
      frame.current = requestAnimationFrame(paint);
    };
    frame.current = requestAnimationFrame(paint);
  }, [messageId, sourceText]);

  useLayoutEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    },
    [],
  );

  const displayedText = display.messageId === messageId ? display.text : sourceText;
  return { displayedText, isAnimating: displayedText !== sourceText };
}

function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);
  const isTouchDevice = useHasOnScreenKeyboard();

  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const assistantMarkdown = row.displayMarkdown ?? row.message.text;
  const sourceMessageText = assistantMarkdown || (row.message.streaming ? "" : "(empty response)");
  const normalizeCodexCitations = ctx.activeProvider === "codex";
  const { displayedText: messageText, isAnimating } = useSmoothedAssistantText(
    row.message.id,
    sourceMessageText,
  );
  // Saved images belong to the exact chat/message, not its selected provider.
  // Keep their authenticated renderer mounted across provider switches; the
  // server independently admits new publication only for supported providers.
  const imageContext = useMemo(
    () =>
      ctx.activeThreadId
        ? {
            environmentId: ctx.activeThreadEnvironmentId,
            threadId: ctx.activeThreadId,
            messageId: row.message.id,
            isStreaming: Boolean(row.message.streaming || isAnimating),
            onImageExpand: ctx.onImageExpand,
          }
        : undefined,
    [
      ctx.activeThreadEnvironmentId,
      ctx.activeThreadId,
      ctx.onImageExpand,
      row.message.id,
      row.message.streaming,
      isAnimating,
    ],
  );
  // Native context-menu copies have no button to flip, so confirm inline in
  // the message's meta row instead of a toast.
  const [contextCopied, setContextCopied] = useState(false);
  useEffect(() => {
    if (!contextCopied) return;
    const timer = window.setTimeout(() => setContextCopied(false), 1_200);
    return () => window.clearTimeout(timer);
  }, [contextCopied]);
  const canForkAssistantMessage =
    ctx.activeProvider === "claudeAgent" &&
    Boolean(ctx.onForkMessage) &&
    !activity.messageForkDisabled &&
    !activity.isWorking &&
    !activity.isRevertingCheckpoint &&
    !row.message.streaming;
  const touchTargetRef = useRef<{
    target: EventTarget | null;
    currentTarget: HTMLDivElement | null;
  } | null>(null);

  const showAssistantActionMenu = useCallback(
    async (
      position: { x: number; y: number },
      eventTarget: EventTarget | null,
      currentTarget: HTMLElement | null,
      includeFork: boolean,
    ) => {
      const localApi = readLocalApi();
      if (!localApi) {
        return;
      }

      // This menu replaces the native one, so offer the link under the pointer
      // too (file links have their own menu and never reach this handler).
      const link = currentTarget ? findCopyableMessageLink(eventTarget, currentTarget) : null;
      const clicked = await localApi.contextMenu.show<AssistantMessageContextMenuAction>(
        [
          ...(link
            ? [
                {
                  id: "copy-link" as const,
                  label: uiText("Copy link", undefined, undefined, uiLocale),
                },
              ]
            : []),
          { id: "copy-message", label: uiText("Copy message", undefined, undefined, uiLocale) },
          ...(includeFork && canForkAssistantMessage
            ? [
                {
                  id: "fork" as const,
                  label: uiText("Fork from this message", undefined, undefined, uiLocale),
                },
              ]
            : []),
        ],
        position,
      );

      if (clicked === "copy-link" && link) {
        try {
          await copyTextToClipboard(link.url);
          // Confirm beside the link itself, like copied file paths.
          if (link.anchor.isConnected) {
            anchoredToastManager.add({
              data: { tooltipStyle: true },
              positionerProps: { anchor: link.anchor },
              timeout: 1200,
              title: uiText("Link copied", undefined, undefined, uiLocale),
            });
          }
        } catch (error) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText("Unable to copy link", undefined, undefined, uiLocale),
              description:
                error instanceof Error
                  ? error.message
                  : uiText("Clipboard write failed.", undefined, undefined, uiLocale),
            }),
          );
        }
        return;
      }

      if (clicked === "copy-message") {
        const copyText = prepareChatMessageMarkdownCopyText(assistantMarkdown, {
          provider: ctx.activeProvider,
          cwd: ctx.markdownCwd,
          streaming: row.message.streaming,
        });
        if (!copyText) return;
        try {
          await copyTextToClipboard(copyText);
          setContextCopied(true);
        } catch (error) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: uiText("Unable to copy message", undefined, undefined, uiLocale),
              description:
                error instanceof Error
                  ? error.message
                  : uiText("Clipboard write failed.", undefined, undefined, uiLocale),
            }),
          );
        }
        return;
      }

      if (clicked === "fork") {
        ctx.onForkMessage?.(row.message.id);
      }
    },
    [
      assistantMarkdown,
      canForkAssistantMessage,
      ctx,
      row.message.id,
      row.message.streaming,
      uiLocale,
    ],
  );

  const handleContextMenu = useCallback(
    async (event: ReactMouseEvent<HTMLDivElement>) => {
      // On touch devices the contextmenu event comes from a long-press, which
      // should start native text selection rather than open the custom copy
      // menu — otherwise text on the page can never be selected.
      if (hasOnScreenKeyboard()) {
        return;
      }
      if (hasActiveTextSelection()) {
        return;
      }

      const localApi = readLocalApi();
      if (!localApi) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      await showAssistantActionMenu(
        { x: event.clientX, y: event.clientY },
        event.target,
        event.currentTarget,
        false,
      );
    },
    [showAssistantActionMenu],
  );

  const assistantLongPressHandlers = useLongPress({
    enabled: isTouchDevice,
    delayMs: 500,
    onLongPress: (position) => {
      if (hasActiveTextSelection()) {
        return;
      }
      const captured = touchTargetRef.current;
      void showAssistantActionMenu(
        position,
        captured?.target ?? null,
        captured?.currentTarget ?? null,
        true,
      );
    },
  });

  return (
    <div
      className="relative min-w-0 px-1 py-0.5"
      onContextMenu={handleContextMenu}
      onTouchStart={(event) => {
        touchTargetRef.current = {
          target: event.target,
          currentTarget: event.currentTarget,
        };
        assistantLongPressHandlers.onTouchStart(event);
      }}
      onTouchMove={assistantLongPressHandlers.onTouchMove}
      onTouchEnd={assistantLongPressHandlers.onTouchEnd}
      onTouchCancel={assistantLongPressHandlers.onTouchCancel}
      onClickCapture={assistantLongPressHandlers.onClickCapture}
    >
      <div data-chat-copy-region="assistant" data-chat-copy-message-id={row.message.id}>
        <ChatMarkdown
          text={messageText}
          imageContext={imageContext}
          cwd={ctx.markdownCwd}
          additionalWorkspaceRoots={ctx.additionalWorkspaceRoots}
          isStreaming={row.message.streaming || isAnimating || messageText !== sourceMessageText}
          codexAssistantPhase={normalizeCodexCitations ? "unknown" : undefined}
          normalizeCodexCitations={normalizeCodexCitations}
          renderFileCitations
          skills={ctx.skills}
        />
      </div>
      <div
        className={cn(
          "mt-1.5 flex items-center gap-2 [@media(hover:hover)]:absolute [@media(hover:hover)]:left-1 [@media(hover:hover)]:top-full [@media(hover:hover)]:mt-0.5",
          contextCopied ? "opacity-100" : ASSISTANT_MESSAGE_META_REVEAL_CLASS_NAME,
        )}
        data-assistant-message-footer="true"
      >
        <p
          className={cn(
            "text-2xs text-subtle-foreground tabular-nums",
            ASSISTANT_MESSAGE_META_REVEAL_CLASS_NAME,
          )}
          data-message-meta="true"
        >
          {row.message.streaming ? (
            <LiveMessageMeta
              createdAt={row.message.createdAt}
              durationStart={row.durationStart}
              timestampFormat={ctx.timestampFormat}
            />
          ) : (
            uiPresentation.formatMessageMeta(
              row.message.createdAt,
              uiPresentation.formatElapsed(row.durationStart, row.message.completedAt),
              ctx.timestampFormat,
            )
          )}
        </p>
        <AssistantCopyButton row={row} />
        {!row.message.streaming && <ForkMessageButton messageId={row.message.id} />}
        {contextCopied ? (
          <span role="status" className="text-2xs text-subtle-foreground animate-enter-fade">
            {uiText("Copied", undefined, undefined, uiLocale)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function AssistantCompletionDivider({ completionSummary }: { completionSummary: string | null }) {
  return (
    <div className="my-3 flex items-center gap-3" data-completion-divider="true">
      <span className="h-px flex-1 bg-border-subtle" />
      {completionSummary ? (
        <>
          <span className="text-2xs text-subtle-foreground tabular-nums">{completionSummary}</span>
          <span className="h-px flex-1 bg-border-subtle" />
        </>
      ) : null}
    </div>
  );
}

function AssistantCopyButton({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  // Only these: preparing a long reply is slow and must not repeat for others.
  const { activeProvider, markdownCwd } = use(TimelineRowCtx);
  const { streaming } = row.message;
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: row.displayMarkdown ?? row.message.text ?? null,
    showCopyButton: row.showAssistantCopyButton,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  const copyText = prepareChatMessageMarkdownCopyText(assistantCopyState.text ?? "", {
    provider: activeProvider,
    cwd: markdownCwd,
    streaming,
  });
  if (!copyText) return null;
  return (
    <div className={cn("flex items-center", ASSISTANT_MESSAGE_META_REVEAL_CLASS_NAME)}>
      <MessageCopyButton
        text={copyText}
        size="icon-xs"
        variant="outline"
        className={MESSAGE_ACTION_BUTTON_CLASS_NAME}
      />
    </div>
  );
}

function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);

  return (
    <div className="min-w-0 px-1 py-0.5">
      <ProposedPlanCard
        planMarkdown={row.proposedPlan.planMarkdown}
        environmentId={ctx.activeThreadEnvironmentId}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
      />
    </div>
  );
}

function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const uiLocale = useUiLocale();

  return (
    <div className="py-0.5 pl-1.5">
      <div className="flex items-center gap-2 pt-1 text-2xs text-muted-foreground">
        <span className="inline-flex items-center gap-[3px]">
          <span className="h-1 w-1 rounded-full bg-muted-foreground/30 animate-pulse" />
          <span className="h-1 w-1 rounded-full bg-muted-foreground/30 animate-pulse [animation-delay:200ms]" />
          <span className="h-1 w-1 rounded-full bg-muted-foreground/30 animate-pulse [animation-delay:400ms]" />
        </span>
        <span>
          {row.createdAt ? (
            <>
              {uiText("Working for ", undefined, undefined, uiLocale)}
              <WorkingTimer createdAt={row.createdAt} />
            </>
          ) : (
            uiText("Working…", undefined, undefined, uiLocale)
          )}
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Self-ticking labels — update their own text nodes so elapsed-time display
// does not create a React commit every second while a response is streaming.
// ---------------------------------------------------------------------------

/** Live "Working for Xs" label. */
function WorkingTimer({ createdAt }: { createdAt: string }) {
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const textRef = useRef<HTMLSpanElement>(null);
  const initialText = uiPresentation.formatWorkingTimerNow(createdAt);

  useEffect(() => {
    const updateText = () => {
      if (textRef.current) {
        textRef.current.textContent = uiPresentation.formatWorkingTimerNow(createdAt);
      }
    };
    updateText();
    const id = setInterval(updateText, 1000);
    return () => clearInterval(id);
  }, [createdAt]);

  return <span ref={textRef}>{initialText}</span>;
}

/** Live timestamp + elapsed duration for a streaming assistant message. */
function LiveMessageMeta({
  createdAt,
  durationStart,
  timestampFormat,
}: {
  createdAt: string;
  durationStart: string | null | undefined;
  timestampFormat: TimestampFormat;
}) {
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const textRef = useRef<HTMLSpanElement>(null);
  const initialText = uiPresentation.formatLiveMessageMetaNow(
    createdAt,
    durationStart,
    timestampFormat,
  );

  useEffect(() => {
    const updateText = () => {
      if (textRef.current) {
        textRef.current.textContent = uiPresentation.formatLiveMessageMetaNow(
          createdAt,
          durationStart,
          timestampFormat,
        );
      }
    };
    updateText();
    if (!durationStart) {
      return;
    }
    const id = setInterval(updateText, 1000);
    return () => clearInterval(id);
  }, [createdAt, durationStart, timestampFormat]);

  return <span ref={textRef}>{initialText}</span>;
}

// ---------------------------------------------------------------------------
// Extracted row sections — own their state / store subscriptions so changes
// re-render only the affected row, not the entire list.
// ---------------------------------------------------------------------------

function mergeHistoricalActivityRows(
  rows: ReadonlyArray<OrchestrationThreadActivity>,
): OrchestrationThreadActivity[] {
  const byId = new Map<string, OrchestrationThreadActivity>();
  for (const row of rows) {
    byId.set(row.id, row);
  }
  return [...byId.values()].toSorted(compareHistoricalActivityRows);
}

function compareHistoricalActivityRows(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
  if (createdAtComparison !== 0) {
    return createdAtComparison;
  }
  return left.id.localeCompare(right.id);
}

type EarlierWorkLogFilters = Pick<
  HistoricalWorkLogSummary,
  "excludeActivityIds" | "excludeOperations" | "excludeTurnStartAck" | "presenceRevision"
>;

interface EarlierWorkLogState {
  readonly owner: string;
  readonly upper: OrchestrationThreadActivityCursor | null;
  readonly next: OrchestrationThreadActivityCursor | null;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly loaded: boolean;
  readonly hasOlder: boolean;
  readonly truncated: boolean;
  readonly loading: boolean;
  readonly error: boolean;
  readonly lastRequest:
    | ({
        readonly before: OrchestrationThreadActivityCursor;
        readonly older: boolean;
      } & EarlierWorkLogFilters)
    | null;
}

function emptyEarlierWorkLog(owner: string): EarlierWorkLogState {
  return {
    owner,
    upper: null,
    next: null,
    activities: [],
    loaded: false,
    hasOlder: false,
    truncated: false,
    loading: false,
    error: false,
    lastRequest: null,
  };
}

function withoutPrimarySummaries(
  entries: ReadonlyArray<WorkLogEntry>,
  primarySummaryKeys: ReadonlySet<string>,
): WorkLogEntry[] {
  // Only suppress the exact Claude turn/block already shown in primary prose.
  // OpenCode thinking, reused ids in another turn and older unloaded history
  // keep their existing bounded disclosure; text equality is never identity.
  return entries.filter((entry) => {
    const key = primaryClaudeSummaryKey(entry);
    return key === undefined || !primarySummaryKeys.has(key);
  });
}

/**
 * An explicit reader for work evicted from the bounded current-turn window.
 * Its immutable upper filter does not drift as tokens arrive. Every response
 * is fenced to the requesting owner/generation and remains presentation data;
 * it never enters the live store or confers provider/task control authority.
 */
const EarlierWorkLogSection = memo(function EarlierWorkLogSection({
  row,
}: {
  row: Extract<MessagesTimelineRow, { kind: "historical-work" }>;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const ctx = use(TimelineRowCtx);
  const { onHistoricalWorkLogPresenceResolved } = ctx;
  const owner = JSON.stringify([ctx.activeThreadEnvironmentId, ctx.activeThreadId, row.turnId]);
  const ownerRef = useRef(owner);
  const generationRef = useRef(0);
  const pendingRef = useRef<string | null>(null);
  const [expandedOwner, setExpandedOwner] = useState<string | null>(null);
  const [state, setState] = useState(() => emptyEarlierWorkLog(owner));
  const current = state.owner === owner ? state : emptyEarlierWorkLog(owner);
  const isExpanded = expandedOwner === owner;

  useLayoutEffect(() => {
    ownerRef.current = owner;
    return () => {
      // Cleanup also fences a request when a virtualized row unmounts. Merely
      // collapsing the disclosure is not provider cancellation or a new turn.
      generationRef.current++;
      pendingRef.current = null;
    };
  }, [owner]);

  const loadPage = useCallback(
    async (
      before: OrchestrationThreadActivityCursor,
      older: boolean,
      {
        excludeActivityIds,
        excludeOperations,
        excludeTurnStartAck,
        presenceRevision,
      }: EarlierWorkLogFilters,
    ) => {
      if (pendingRef.current === owner) return;
      const generation = ++generationRef.current;
      const threadId = ctx.activeThreadId;
      pendingRef.current = owner;
      const stillOwned = () => ownerRef.current === owner && generationRef.current === generation;
      const limit = older ? HISTORICAL_WORK_LOG_PAGE_SIZE : HISTORICAL_WORK_LOG_PREVIEW_LIMIT;
      setState((previous) => ({
        ...(older && previous.owner === owner ? previous : emptyEarlierWorkLog(owner)),
        upper: older && previous.owner === owner ? previous.upper : before,
        loading: true,
        error: false,
        lastRequest: {
          before,
          older,
          ...(excludeActivityIds ? { excludeActivityIds } : {}),
          ...(excludeOperations ? { excludeOperations } : {}),
          ...(excludeTurnStartAck !== undefined ? { excludeTurnStartAck } : {}),
          ...(presenceRevision !== undefined ? { presenceRevision } : {}),
        },
      }));
      try {
        const api = readEnvironmentApi(ctx.activeThreadEnvironmentId);
        if (!api || threadId === null) throw new Error("History disconnected");
        const page = await api.orchestration.getThreadTurnActivityPage({
          threadId,
          turnId: row.turnId,
          offset: 0,
          limit,
          before,
          ...(excludeActivityIds ? { excludeActivityIds } : {}),
          ...(excludeOperations ? { excludeOperations } : {}),
          ...(excludeTurnStartAck !== undefined ? { excludeTurnStartAck } : {}),
        });
        if (!stillOwned()) return;
        validateEarlierWorkLogPage({
          page,
          threadId,
          turnId: row.turnId,
          before,
          limit,
          ...(excludeActivityIds ? { excludeActivityIds } : {}),
          ...(excludeOperations ? { excludeOperations } : {}),
          ...(excludeTurnStartAck !== undefined ? { excludeTurnStartAck } : {}),
        });
        setState((previous) => {
          if (!stillOwned() || previous.owner !== owner) return previous;
          return {
            ...previous,
            activities: older
              ? mergeEarlierWorkLogPages(page.activities, previous.activities)
              : page.activities,
            next: page.activities[0] ? activityCursor(page.activities[0]) : null,
            hasOlder: page.totalCount > page.activities.length,
            truncated:
              older &&
              (previous.truncated ||
                new Set([...page.activities, ...previous.activities].map((activity) => activity.id))
                  .size > EARLIER_WORK_LOG_RETAINED_LIMIT),
            loaded: true,
            loading: false,
            error: false,
          };
        });
      } catch {
        if (stillOwned())
          setState((previous) =>
            previous.owner === owner ? { ...previous, loading: false, error: true } : previous,
          );
      } finally {
        if (stillOwned()) pendingRef.current = null;
      }
    },
    [ctx.activeThreadEnvironmentId, ctx.activeThreadId, owner, row.turnId],
  );

  const visibleEntries = useMemo(
    () =>
      withoutPrimarySummaries(
        uiPresentation.deriveEarlierWorkLogEntries({
          activities: current.activities,
          liveActivities: row.summary.liveActivities ?? [],
          turnId: row.turnId,
        }),
        ctx.primarySummaryKeys,
      ),
    [
      current.activities,
      row.summary.liveActivities,
      row.turnId,
      uiPresentation,
      ctx.primarySummaryKeys,
    ],
  );
  const showLoading = useDelayedFlag(isExpanded && current.loading && visibleEntries.length === 0);
  const before = row.summary.before;
  const exhaustedEmpty =
    current.loaded &&
    !current.loading &&
    !current.error &&
    !current.hasOlder &&
    visibleEntries.length === 0;
  useLayoutEffect(() => {
    if (
      exhaustedEmpty &&
      current.lastRequest &&
      (current.lastRequest.presenceRevision !== row.summary.presenceRevision ||
        current.lastRequest.excludeTurnStartAck !== row.summary.excludeTurnStartAck ||
        JSON.stringify(current.lastRequest.excludeOperations ?? []) !==
          JSON.stringify(row.summary.excludeOperations ?? []) ||
        JSON.stringify(current.lastRequest.excludeActivityIds ?? []) !==
          JSON.stringify(row.summary.excludeActivityIds ?? []))
    ) {
      // A captured empty range stays hidden through context-only movement.
      // Actual newly evicted work or changed settings may make this row useful
      // again. Reset only the empty reader, without fetching an activity page.
      setState(emptyEarlierWorkLog(owner));
      setExpandedOwner(null);
    }
  }, [
    exhaustedEmpty,
    current.lastRequest,
    owner,
    row.summary.presenceRevision,
    row.summary.excludeTurnStartAck,
    row.summary.excludeActivityIds,
    row.summary.excludeOperations,
  ]);
  useEffect(() => {
    // An exhausted *captured* range cannot prove a later, larger range empty.
    // Only publish a negative when it still matches the current disclosure.
    if (
      current.loaded &&
      !current.hasOlder &&
      visibleEntries.length === 0 &&
      before &&
      current.upper &&
      current.lastRequest?.excludeTurnStartAck === row.summary.excludeTurnStartAck &&
      JSON.stringify(current.lastRequest?.excludeOperations ?? []) ===
        JSON.stringify(row.summary.excludeOperations ?? []) &&
      JSON.stringify(current.lastRequest?.excludeActivityIds ?? []) ===
        JSON.stringify(row.summary.excludeActivityIds ?? []) &&
      cursorKey(before) === cursorKey(current.upper)
    ) {
      onHistoricalWorkLogPresenceResolved(row.turnId, false);
    }
  }, [
    before,
    current.loaded,
    current.hasOlder,
    current.upper,
    current.lastRequest,
    onHistoricalWorkLogPresenceResolved,
    row.turnId,
    row.summary.excludeActivityIds,
    row.summary.excludeOperations,
    row.summary.excludeTurnStartAck,
    visibleEntries.length,
  ]);

  // An exhausted empty page must not paint an empty disclosure while its
  // negative presence receipt propagates to the owning virtualized list.
  if (exhaustedEmpty) return null;

  return (
    <div
      className="rounded-xl border border-border-subtle bg-card"
      data-historical-work-log-row={isExpanded ? "expanded" : "collapsed"}
    >
      <CornerSparkles />
      <VisualLayers target="toolCard" />
      <div className="flex min-w-0 items-center justify-between gap-2 pr-2">
        <button
          type="button"
          aria-expanded={isExpanded}
          className="focus-ring flex min-w-0 flex-1 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-left text-2xs text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground"
          onClick={() => {
            setExpandedOwner(isExpanded ? null : owner);
            if (!isExpanded && !current.loaded && before) void loadPage(before, false, row.summary);
          }}
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn(
              "size-3 shrink-0 transition-transform duration-(--duration-fast) ease-out",
              isExpanded && "rotate-90",
            )}
          />
          <span className="truncate font-medium text-muted-foreground">
            <UiMessage
              message={"Earlier work<slot1></slot1>"}
              slots={{
                slot1:
                  current.loaded && visibleEntries.length > 0
                    ? ` (${visibleEntries.length}${current.hasOlder || current.truncated ? "+" : ""})`
                    : "",
              }}
            />
          </span>
        </button>
        {isExpanded ? (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={current.loading}
              className="focus-ring rounded-sm text-2xs text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground disabled:opacity-50"
              onClick={() => {
                if (before) void loadPage(before, false, row.summary);
              }}
            >
              {uiText("Recent", undefined, undefined, uiLocale)}
            </button>
            {current.hasOlder && current.next ? (
              <button
                type="button"
                disabled={current.loading}
                className="focus-ring rounded-sm text-2xs text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground disabled:opacity-50"
                onClick={() => {
                  if (current.next) void loadPage(current.next, true, row.summary);
                }}
              >
                {current.loading
                  ? uiText("Loading…", undefined, undefined, uiLocale)
                  : uiText("Show older", undefined, undefined, uiLocale)}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {isExpanded ? (
        <div className="px-2 pb-1.5 animate-enter-rise">
          {visibleEntries.length > 0 ? (
            <IntentAwareWorkLogList
              entries={visibleEntries}
              scrollable={visibleEntries.length > MAX_VISIBLE_WORK_LOG_ENTRIES}
              workspaceRoot={ctx.workspaceRoot}
            />
          ) : showLoading ? (
            <div
              role="status"
              aria-label={uiText("Loading earlier work", undefined, undefined, uiLocale)}
              className="space-y-1.5 px-1 py-1"
            >
              <Skeleton className="h-3 w-3/5" />
              <Skeleton className="h-3 w-2/5" />
            </div>
          ) : current.loaded && !current.error && !current.loading ? (
            <p className="px-0.5 py-1 text-2xs text-subtle-foreground">
              {uiText("No earlier commands in this page.", undefined, undefined, uiLocale)}
            </p>
          ) : null}
          {current.error ? (
            <div
              className="flex items-center gap-2 px-0.5 py-1 text-2xs text-subtle-foreground"
              role="status"
            >
              <span>{uiText("Couldn’t load earlier work.", undefined, undefined, uiLocale)}</span>
              <button
                type="button"
                className="focus-ring rounded-sm font-medium text-muted-foreground hover:text-foreground"
                onClick={() => {
                  if (current.lastRequest)
                    void loadPage(
                      current.lastRequest.before,
                      current.lastRequest.older,
                      current.lastRequest,
                    );
                }}
              >
                {uiText("Retry", undefined, undefined, uiLocale)}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

type HistoricalWorkLogError = "disconnected" | "initial" | "older" | "all";

const isHistoricalWorkLogPage = Schema.is(OrchestrationThreadTurnActivityPage);

/** Offset history has no cursor echo, but must still bind every received row
 * to the requested exact chat/turn and finite page before private details can
 * enter the reader. Count and page use the same authenticated server query. */
function validateHistoricalWorkLogPage(input: {
  readonly page: OrchestrationThreadTurnActivityPage;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly offset: number;
  readonly limit: number;
}): void {
  const { page, threadId, turnId, offset, limit } = input;
  if (
    !isHistoricalWorkLogPage(page) ||
    page.threadId !== threadId ||
    page.turnId !== turnId ||
    page.offset !== offset ||
    page.limit !== limit ||
    page.before !== undefined ||
    page.excludeActivityIds !== undefined ||
    page.excludeOperations !== undefined ||
    page.excludeTurnStartAck !== undefined ||
    !Number.isSafeInteger(page.totalCount) ||
    page.totalCount < 0 ||
    page.activities.length !== Math.min(limit, Math.max(0, page.totalCount - offset))
  )
    throw new Error("Invalid historical work page");
  const ids = new Set<string>();
  let previous: OrchestrationThreadActivityCursor | undefined;
  for (const activity of page.activities) {
    const cursor = activityCursor(activity);
    if (
      activity.turnId !== turnId ||
      ids.has(activity.id) ||
      (activity.sequence !== undefined &&
        (!Number.isSafeInteger(activity.sequence) || activity.sequence < 0)) ||
      (previous && compareActivityCursors(previous, cursor) >= 0)
    )
      throw new Error("Invalid historical work order");
    ids.add(activity.id);
    previous = cursor;
  }
}

/** Keep the failed operation's finite identity, not its startup-language copy. */
function formatHistoricalWorkLogError(error: HistoricalWorkLogError, locale: UiLocale): string {
  switch (error) {
    case "disconnected":
      return uiText("Work log unavailable while disconnected.", undefined, undefined, locale);
    case "initial":
      return uiText("Couldn’t load the work log.", undefined, undefined, locale);
    case "older":
      return uiText("Couldn’t load older entries.", undefined, undefined, locale);
    case "all":
      return uiText("Couldn’t load the full work log.", undefined, undefined, locale);
  }
}

const HistoricalWorkLogSection = memo(function HistoricalWorkLogSection({
  row,
}: {
  row: Extract<MessagesTimelineRow, { kind: "historical-work" }>;
}) {
  const ctx = use(TimelineRowCtx);
  // Turn IDs and chat IDs can legitimately repeat on another environment.
  // Remount the whole private reader before paint instead of resetting its
  // arrays in an effect which could briefly reveal the previous owner's page.
  const owner = JSON.stringify([ctx.activeThreadEnvironmentId, ctx.activeThreadId, row.turnId]);
  return <HistoricalWorkLogReader key={owner} row={row} />;
});

/** Owns its expansion/page state for exactly one environment/chat/turn.
 * Collapsing keeps completed pages but retires any still-pending read. */
const HistoricalWorkLogReader = memo(function HistoricalWorkLogReader({
  row,
}: {
  row: Extract<MessagesTimelineRow, { kind: "historical-work" }>;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const ctx = use(TimelineRowCtx);
  const { onHistoricalWorkLogPresenceResolved, workspaceRoot } = ctx;
  const [isExpanded, setIsExpanded] = useState(false);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [activityRows, setActivityRows] = useState<ReadonlyArray<OrchestrationThreadActivity>>([]);
  const [loadedOffset, setLoadedOffset] = useState<number | null>(null);
  const [initialPageLoaded, setInitialPageLoaded] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [loadErrorCode, setLoadErrorCode] = useState<HistoricalWorkLogError | null>(null);
  const mountedRef = useRef(false);
  const expandedRef = useRef(false);
  const generationRef = useRef(0);
  const pendingGenerationRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      expandedRef.current = false;
      generationRef.current++;
      pendingGenerationRef.current = null;
    };
  }, []);
  const beginRequest = useCallback((): number | null => {
    if (!mountedRef.current || !expandedRef.current || pendingGenerationRef.current !== null)
      return null;
    const generation = ++generationRef.current;
    pendingGenerationRef.current = generation;
    return generation;
  }, []);
  const ownsRequest = useCallback(
    (generation: number): boolean =>
      mountedRef.current &&
      expandedRef.current &&
      generationRef.current === generation &&
      pendingGenerationRef.current === generation,
    [],
  );

  useEffect(() => {
    if (!isExpanded || initialPageLoaded) {
      return;
    }
    const generation = beginRequest();
    if (generation === null) return;
    const stillOwned = () => ownsRequest(generation);
    const api = readEnvironmentApi(ctx.activeThreadEnvironmentId);
    const activeThreadId = ctx.activeThreadId;
    if (!api || activeThreadId === null) {
      // No page was admitted. Keep explicit close/reopen retry available after
      // reconnect rather than permanently treating absence as loaded history.
      setLoadErrorCode("disconnected");
      pendingGenerationRef.current = null;
      return;
    }

    const loadInitialPage = async () => {
      setIsLoading(true);
      setLoadErrorCode(null);
      try {
        const countPage = await api.orchestration.getThreadTurnActivityPage({
          threadId: activeThreadId,
          turnId: row.turnId,
          offset: 0,
          limit: 1,
        });
        if (!stillOwned()) return;
        validateHistoricalWorkLogPage({
          page: countPage,
          threadId: activeThreadId,
          turnId: row.turnId,
          offset: 0,
          limit: 1,
        });
        const knownTotal = countPage.totalCount;
        setTotalCount(knownTotal);
        if (knownTotal <= 0) {
          setActivityRows([]);
          setLoadedOffset(0);
          setInitialPageLoaded(true);
          return;
        }
        const limit = Math.min(HISTORICAL_WORK_LOG_PREVIEW_LIMIT, knownTotal);
        const offset = Math.max(0, knownTotal - limit);
        const page = await api.orchestration.getThreadTurnActivityPage({
          threadId: activeThreadId,
          turnId: row.turnId,
          offset,
          limit,
        });
        if (!stillOwned()) return;
        validateHistoricalWorkLogPage({
          page,
          threadId: activeThreadId,
          turnId: row.turnId,
          offset,
          limit,
        });
        setTotalCount(page.totalCount);
        setActivityRows(page.activities);
        setLoadedOffset(page.offset);
        setInitialPageLoaded(true);
      } catch {
        if (stillOwned()) {
          setLoadErrorCode("initial");
        }
      } finally {
        if (stillOwned()) {
          setIsLoading(false);
          pendingGenerationRef.current = null;
        }
      }
    };

    void loadInitialPage();
    return () => {
      if (pendingGenerationRef.current === generation) {
        generationRef.current++;
        pendingGenerationRef.current = null;
      }
    };
  }, [
    ctx.activeThreadEnvironmentId,
    ctx.activeThreadId,
    beginRequest,
    initialPageLoaded,
    isExpanded,
    onHistoricalWorkLogPresenceResolved,
    ownsRequest,
    row.turnId,
  ]);

  const visibleEntries = useMemo(() => {
    if (activityRows.length > 0) {
      return withoutPrimarySummaries(
        uiPresentation.deriveWorkLogEntries(activityRows, row.turnId, {
          terminalTurnIds:
            row.summary.isHistoricalTurn === false ? undefined : new Set([row.turnId]),
        }),
        ctx.primarySummaryKeys,
      );
    }
    return withoutPrimarySummaries(
      row.summary.previewEntries.slice(-HISTORICAL_WORK_LOG_PREVIEW_LIMIT),
      ctx.primarySummaryKeys,
    );
  }, [
    activityRows,
    row.summary.previewEntries,
    row.summary.isHistoricalTurn,
    row.turnId,
    uiPresentation,
    ctx.primarySummaryKeys,
  ]);
  const subagentEntries = useMemo(() => {
    const hydratedEntries = uiPresentation.deriveSubagentWorkEntries(activityRows, row.turnId, {
      terminalTurnIds: row.summary.isHistoricalTurn === false ? undefined : new Set([row.turnId]),
      runtimeSession: ctx.subagentRuntimeSession,
    });
    return mergeHistoricalSubagentEntries(
      row.summary.subagentEntries ?? [],
      hydratedEntries,
      ctx.subagentRuntimeSession,
    ).map((entry) => reconcileSubagentWorkEntryRuntime(entry, ctx.subagentRuntimeSession));
  }, [
    activityRows,
    row.summary.subagentEntries,
    row.summary.isHistoricalTurn,
    row.turnId,
    ctx.subagentRuntimeSession,
    uiPresentation,
  ]);
  const historicalWorkLogDisplayState = uiPresentation.deriveHistoricalWorkLogDisplayState({
    snapshotEntryCount: row.summary.snapshotEntryCount,
    previewEntryCount: row.summary.previewEntries.length,
    visibleEntryCount: visibleEntries.length,
    loadedRawActivityCount: activityRows.length,
    rawTotalCount: totalCount,
    loadedOffset,
  });
  const countLabel = historicalWorkLogDisplayState.countLabel;
  // The latest saved label previews a collapsed log; nothing else is shown
  // when no preview exists (no implementation placeholders).
  const compactEntry = row.summary.previewEntries.at(-1);
  const compactSummary =
    compactEntry && !compactEntry.providerDiagnostic && !workEntryFailed(compactEntry)
      ? workLogDisplayLabel(compactEntry)
      : null;
  const hasOlder =
    loadedOffset !== null
      ? loadedOffset > 0
      : totalCount !== null
        ? totalCount > Math.max(activityRows.length, row.summary.previewEntries.length)
        : false;
  const canShowAll =
    hasOlder && totalCount !== null && totalCount <= HISTORICAL_WORK_LOG_SHOW_ALL_LIMIT;

  useEffect(() => {
    if (!initialPageLoaded || loadedOffset !== 0) return;
    // The activity page also contains subagent lifecycle rows. Once every raw
    // row is present, publish presence from the derived command/tool list—not
    // from raw totalCount—so a child-only turn never masquerades as Work Log.
    onHistoricalWorkLogPresenceResolved(row.turnId, visibleEntries.length > 0);
  }, [
    initialPageLoaded,
    loadedOffset,
    onHistoricalWorkLogPresenceResolved,
    row.turnId,
    visibleEntries.length,
  ]);

  const loadOlderPage = useCallback(async () => {
    if (loadedOffset === null || loadedOffset <= 0 || isLoadingOlder) {
      return;
    }
    const api = readEnvironmentApi(ctx.activeThreadEnvironmentId);
    const activeThreadId = ctx.activeThreadId;
    if (!api || activeThreadId === null) {
      setLoadErrorCode("disconnected");
      return;
    }
    const generation = beginRequest();
    if (generation === null) return;
    const stillOwned = () => ownsRequest(generation);
    const nextOffset = Math.max(0, loadedOffset - HISTORICAL_WORK_LOG_PAGE_SIZE);
    const limit = loadedOffset - nextOffset;
    setIsLoadingOlder(true);
    setLoadErrorCode(null);
    try {
      const page = await api.orchestration.getThreadTurnActivityPage({
        threadId: activeThreadId,
        turnId: row.turnId,
        offset: nextOffset,
        limit,
      });
      if (!stillOwned()) return;
      validateHistoricalWorkLogPage({
        page,
        threadId: activeThreadId,
        turnId: row.turnId,
        offset: nextOffset,
        limit,
      });
      setTotalCount(page.totalCount);
      setActivityRows((current) =>
        mountedRef.current && expandedRef.current && generationRef.current === generation
          ? mergeHistoricalActivityRows([...page.activities, ...current])
          : current,
      );
      setLoadedOffset(page.offset);
    } catch {
      if (stillOwned()) setLoadErrorCode("older");
    } finally {
      if (stillOwned()) {
        setIsLoadingOlder(false);
        pendingGenerationRef.current = null;
      }
    }
  }, [
    beginRequest,
    ctx.activeThreadEnvironmentId,
    ctx.activeThreadId,
    isLoadingOlder,
    loadedOffset,
    ownsRequest,
    row.turnId,
  ]);

  const loadAllPages = useCallback(async () => {
    if (totalCount === null || totalCount <= 0 || totalCount > HISTORICAL_WORK_LOG_SHOW_ALL_LIMIT) {
      return;
    }
    const api = readEnvironmentApi(ctx.activeThreadEnvironmentId);
    const activeThreadId = ctx.activeThreadId;
    if (!api || activeThreadId === null) {
      setLoadErrorCode("disconnected");
      return;
    }
    const generation = beginRequest();
    if (generation === null) return;
    const stillOwned = () => ownsRequest(generation);
    setIsLoadingOlder(true);
    setLoadErrorCode(null);
    try {
      const page = await api.orchestration.getThreadTurnActivityPage({
        threadId: activeThreadId,
        turnId: row.turnId,
        offset: 0,
        limit: totalCount,
      });
      if (!stillOwned()) return;
      validateHistoricalWorkLogPage({
        page,
        threadId: activeThreadId,
        turnId: row.turnId,
        offset: 0,
        limit: totalCount,
      });
      setTotalCount(page.totalCount);
      setActivityRows(page.activities);
      setLoadedOffset(page.offset);
    } catch {
      if (stillOwned()) setLoadErrorCode("all");
    } finally {
      if (stillOwned()) {
        setIsLoadingOlder(false);
        pendingGenerationRef.current = null;
      }
    }
  }, [
    beginRequest,
    ctx.activeThreadEnvironmentId,
    ctx.activeThreadId,
    ownsRequest,
    row.turnId,
    totalCount,
  ]);

  // `totalCount` and `loadedOffset` describe raw activities, including the
  // independently rendered subagent lifecycle. Only a complete scan plus an
  // empty derived command/tool list proves that the Work Log itself is empty.
  const workKnownEmpty = initialPageLoaded && loadedOffset === 0 && visibleEntries.length === 0;

  const showLoading = useDelayedFlag(isLoading && visibleEntries.length === 0);

  if (workKnownEmpty) {
    return <SubagentGroupSection entries={subagentEntries} />;
  }

  // Collapsed and expanded share one surface and one header style; the
  // chevron rotates and the revealed rows rise in (docs/style-guide.md §8).
  return (
    <div className="space-y-2">
      <SubagentGroupSection entries={subagentEntries} />
      <div
        className="rounded-xl border border-border-subtle bg-card"
        data-historical-work-log-row={isExpanded ? "expanded" : "collapsed"}
      >
        <CornerSparkles />
        <VisualLayers target="toolCard" />
        <div className="flex min-w-0 items-center justify-between gap-2 pr-2">
          <button
            type="button"
            className="focus-ring flex min-w-0 flex-1 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-left text-2xs text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground"
            aria-expanded={isExpanded}
            onClick={() => {
              const expanded = !expandedRef.current;
              expandedRef.current = expanded;
              if (!expanded) {
                // Retire the exact unfinished read synchronously. Its late
                // success, error and finalizer cannot affect a reopened read;
                // completed pages and their explicit paging position remain.
                generationRef.current++;
                pendingGenerationRef.current = null;
                setIsLoading(false);
                setIsLoadingOlder(false);
              }
              setIsExpanded(expanded);
            }}
          >
            <ChevronRightIcon
              aria-hidden="true"
              className={cn(
                "size-3 shrink-0 transition-transform duration-(--duration-fast) ease-out",
                isExpanded && "rotate-90",
              )}
            />
            <span className="shrink-0 font-medium text-muted-foreground">
              <UiMessage message={"Work log<slot1></slot1>"} slots={{ slot1: countLabel }} />
            </span>
            {!isExpanded && compactSummary ? (
              <span className="truncate">{compactSummary}</span>
            ) : null}
          </button>
          {isExpanded ? (
            <div className="flex shrink-0 items-center gap-2">
              {canShowAll ? (
                <button
                  type="button"
                  className="focus-ring rounded-sm text-2xs text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground disabled:opacity-50"
                  disabled={isLoadingOlder}
                  onClick={loadAllPages}
                >
                  {uiText("Show all", undefined, undefined, uiLocale)}
                </button>
              ) : null}
              {hasOlder ? (
                <button
                  type="button"
                  className="focus-ring rounded-sm text-2xs text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground disabled:opacity-50"
                  disabled={isLoadingOlder}
                  onClick={loadOlderPage}
                >
                  {isLoadingOlder
                    ? uiText("Loading…", undefined, undefined, uiLocale)
                    : uiText("Show older", undefined, undefined, uiLocale)}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {isExpanded ? (
          <div className="px-2 pb-1.5 animate-enter-rise">
            {isLoading && visibleEntries.length === 0 ? (
              showLoading ? (
                <div
                  role="status"
                  aria-label={uiText("Loading work log", undefined, undefined, uiLocale)}
                  className="space-y-1.5 px-1 py-1"
                >
                  <Skeleton className="h-3 w-3/5" />
                  <Skeleton className="h-3 w-2/5" />
                </div>
              ) : null
            ) : visibleEntries.length === 0 ? (
              <p className="px-0.5 py-1 text-2xs text-subtle-foreground">
                {uiText("No commands or tools.", undefined, undefined, uiLocale)}
              </p>
            ) : (
              <div className="space-y-0.5">
                {groupComputerUseEntries(visibleEntries).map(({ entry: workEntry, count }) => (
                  <SimpleWorkEntryRow
                    key={`historical-work-row:${workEntry.id}`}
                    count={count}
                    workEntry={workEntry}
                    workspaceRoot={workspaceRoot}
                  />
                ))}
              </div>
            )}
            {loadErrorCode ? (
              <p className="mt-1 px-0.5 text-2xs text-destructive-foreground">
                {formatHistoricalWorkLogError(loadErrorCode, uiLocale)}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});

const SubagentGroupSection = memo(function SubagentGroupSection(props: {
  readonly entries: ReadonlyArray<SubagentRosterEntry>;
}) {
  const uiLocale = useUiLocale();

  const { onOpenSubagentDetail } = use(TimelineRowCtx);
  const { subagentDetailOpen } = use(TimelineRowActivityCtx);
  if (props.entries.length === 0) return null;

  return (
    <section
      aria-label={uiText(
        "{count, plural, one {# subagent} other {# subagents}}",
        {
          count: props.entries.length,
        },
        undefined,
        uiLocale,
      )}
      className="rounded-xl border border-border-subtle bg-card px-2 py-1.5"
      data-subagent-turn-group="true"
    >
      <CornerSparkles />
      <VisualLayers target="toolCard" />
      {/* Every row is shown, so the heading carries no count. */}
      <p className="mb-1 px-0.5 text-2xs font-medium text-subtle-foreground">
        {uiText("Subagents", undefined, undefined, uiLocale)}
      </p>
      <div className="space-y-0.5">
        {props.entries.map((entry) => (
          <SubagentRosterRow
            key={`subagent-row:${entry.id}`}
            entry={entry}
            paused={subagentDetailOpen}
            onOpen={onOpenSubagentDetail}
          />
        ))}
      </div>
    </section>
  );
});

const WORK_LOG_FOLLOW_THRESHOLD_PX = 32;

/**
 * A long expanded Work Log is the only inner scroller in the turn row. It
 * follows its tail while the reader stays at the bottom, but never steals the
 * viewport after they scroll upward to inspect an older command.
 */
const IntentAwareWorkLogList = memo(function IntentAwareWorkLogList(props: {
  readonly bookmark?: WorkLogBookmark | undefined;
  readonly bookmarkMode?: WorkLogBookmarkMode;
  readonly autoExpandFailures?: boolean;
  readonly entries: ReadonlyArray<WorkLogEntry>;
  readonly scrollable: boolean;
  readonly entering?: boolean;
  readonly workspaceRoot: string | undefined;
}) {
  const uiLocale = useUiLocale();
  const bookmarkMode = props.bookmarkMode ?? "all";

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [following, setFollowing] = useState(() => !props.bookmark?.readPosition(bookmarkMode));
  const [newEntries, setNewEntries] = useState(0);
  const priorLastIdRef = useRef<string | null>(null);
  // CSS scroll anchoring differs across Electron and WebKit. Retain the
  // visible command's actual offset while a prepended batch changes height.
  const readingAnchor = useRef<{ id: string; top: number } | null>(
    props.bookmark?.readPosition(bookmarkMode) ?? null,
  );
  const rememberAnchor = (node: HTMLDivElement) => {
    const top = node.getBoundingClientRect().top;
    let lo = 0;
    let hi = node.children.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (node.children[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    const child = node.children[lo];
    readingAnchor.current =
      child instanceof HTMLElement && child.dataset.workEntryId
        ? { id: child.dataset.workEntryId, top: child.getBoundingClientRect().top - top }
        : null;
  };
  const lastId = props.entries.at(-1)?.id ?? null;

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const changed = priorLastIdRef.current !== null && priorLastIdRef.current !== lastId;
    priorLastIdRef.current = lastId;
    if (!scroller || !props.scrollable) return;
    if (following) {
      scroller.scrollTop = scroller.scrollHeight;
      setNewEntries(0);
    } else {
      const anchor = readingAnchor.current;
      if (anchor) {
        const child = Array.from(scroller.children).find(
          (item) => item instanceof HTMLElement && item.dataset.workEntryId === anchor.id,
        );
        if (child)
          scroller.scrollTop +=
            child.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.top;
      }
      if (changed) setNewEntries((count) => count + 1);
    }
  }, [following, lastId, props.entries, props.scrollable]);

  const jumpToLatest = () => {
    const scroller = scrollerRef.current;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    props.bookmark?.savePosition(null, bookmarkMode);
    setFollowing(true);
    setNewEntries(0);
  };

  return (
    <div className={cn("relative min-h-0", props.entering && "animate-enter-rise")}>
      <div
        ref={scrollerRef}
        className={cn(
          "space-y-0.5",
          props.scrollable &&
            "max-h-[min(22rem,45vh)] overflow-y-auto overscroll-contain pr-1 [scrollbar-gutter:stable]",
        )}
        data-work-log-scroll={props.scrollable ? "true" : undefined}
        style={props.scrollable ? { overflowAnchor: "none" } : undefined}
        onScroll={(event) => {
          if (!props.scrollable) return;
          const node = event.currentTarget;
          const atBottom =
            node.scrollHeight - node.scrollTop - node.clientHeight <= WORK_LOG_FOLLOW_THRESHOLD_PX;
          if (!atBottom) rememberAnchor(node);
          else readingAnchor.current = null;
          props.bookmark?.savePosition(readingAnchor.current, bookmarkMode);
          setFollowing(atBottom);
          if (atBottom) setNewEntries(0);
        }}
      >
        {groupComputerUseEntries(props.entries).map(({ entry: workEntry, count }) => (
          <div key={`work-row:${workEntry.id}`} data-work-entry-id={workEntry.id}>
            <OrdinaryWorkEntryRow
              count={count}
              workEntry={workEntry}
              workspaceRoot={props.workspaceRoot}
              {...(props.autoExpandFailures ? { autoExpandFailure: true } : {})}
            />
          </div>
        ))}
      </div>
      {newEntries > 0 ? (
        <button
          type="button"
          className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded-full border border-border bg-raised px-2.5 py-1 text-2xs text-foreground shadow-sm transition-colors duration-(--duration-fast) hover:bg-accent"
          data-work-log-jump-to-latest="true"
          onClick={jumpToLatest}
        >
          {newEntries}
          {uiText(" new · Jump to latest", undefined, undefined, uiLocale)}
        </button>
      ) : null}
    </div>
  );
});

const WorkGroupSection = memo(function WorkGroupSection({
  row,
}: {
  row: Extract<MessagesTimelineRow, { kind: "work" }>;
}) {
  const uiLocale = useUiLocale();
  const {
    workspaceRoot,
    activeThreadId,
    activeThreadEnvironmentId,
    expandedWork,
    primarySummaryKeys,
  } = use(TimelineRowCtx);
  const { groupedEntries, workSummary: summary, summaryAbove } = row;
  const [bookmark] = useState<WorkLogBookmark>(
    () => expandedWork.get(row.id) ?? createWorkLogBookmark(),
  );
  const [isExpanded, setIsExpanded] = useState(() => bookmark.readExpanded());
  const [showFailuresOnly, setShowFailuresOnly] = useState(() => bookmark.readFailuresOnly());
  const persistViewState = (nextExpanded: boolean, nextFailuresOnly: boolean) => {
    bookmark.saveViewState(nextExpanded, nextFailuresOnly);
    if (nextExpanded || nextFailuresOnly) expandedWork.set(row.id, bookmark);
    else expandedWork.delete(row.id);
    setIsExpanded(nextExpanded);
    setShowFailuresOnly(nextFailuresOnly);
  };
  const ordinaryEntries = useMemo(
    () =>
      summary
        ? mergeWorkLogRangeEntries([], groupedEntries, summary.turnId)
        : groupedEntries.filter((entry) => !entry.subagent),
    [groupedEntries, summary],
  );
  const subagentEntries = groupedEntries.filter(
    (entry): entry is SubagentRosterEntry => entry.subagent !== undefined,
  );
  const preview = workPreview(summary, ordinaryEntries, primarySummaryKeys, summaryAbove);
  // The local row can lose a prefix between the live snapshot and the
  // metadata receipt. Preserve only the last displayed count while waiting,
  // never deleted payloads or commands from a previous owner.
  const lastId = preview.entries.at(-1)?.id ?? "";
  const [prior, setPrior] = useState({
    total: preview.total,
    failed: preview.failed,
    last: lastId,
  });
  const hold = !summary && prior.last === lastId && prior.total > preview.total;
  const total = hold ? prior.total : preview.total;
  const failures = hold ? prior.failed : preview.failed;
  if (prior.total !== total || prior.failed !== failures || prior.last !== lastId) {
    setPrior({ total, failed: failures, last: lastId });
  }
  const effectiveFailuresOnly = showFailuresOnly && failures > 0;
  const readerActive = isExpanded || effectiveFailuresOnly;
  const reader = useWorkLogRangeReader({
    bookmark,
    owner: row.id,
    environmentId: activeThreadEnvironmentId,
    threadId: activeThreadId,
    turnId: summary?.turnId,
    range: summary?.workRange,
    liveEntries: ordinaryEntries,
    summaryCount: summary
      ? effectiveFailuresOnly
        ? Math.max(summary.failedCount, preview.failed)
        : Math.max(summary.totalCount, preview.total)
      : undefined,
    allRangeTotal: summary ? Math.max(summary.totalCount, preview.total) : undefined,
    failedOnly: effectiveFailuresOnly,
    expanded: readerActive,
  });
  const hiddenCount = Math.max(0, total - preview.entries.length);
  const expandable = hiddenCount > 0 || (summary && ordinaryEntries.length < total) || isExpanded;
  const readerEntries = readerActive
    ? withoutPrimarySummaries(reader.entries, primarySummaryKeys)
    : [];
  const visibleEntries = effectiveFailuresOnly
    ? readerEntries
    : isExpanded && readerEntries.length
      ? readerEntries
      : preview.entries;
  const onlyToolEntries = preview.entries.every(
    (entry) =>
      entry.tone === "tool" ||
      (entry.tone === "error" &&
        Boolean(entry.itemType || entry.command || entry.commandInspection)),
  );
  const showHeader = expandable || !onlyToolEntries || effectiveFailuresOnly;
  const groupLabel = onlyToolEntries
    ? uiText("Tool calls", undefined, undefined, uiLocale)
    : uiText("Work log", undefined, undefined, uiLocale);
  const control =
    "focus-ring rounded-sm text-2xs text-subtle-foreground transition-colors hover:text-foreground disabled:opacity-60";
  return (
    <div className="space-y-2" data-turn-activity-groups="true">
      <SubagentGroupSection entries={subagentEntries} />
      {total > 0 ? (
        <section
          className={cn(
            "rounded-xl border border-border-subtle bg-card px-2 py-1.5",
            !showHeader && "grid grid-cols-[minmax(0,1fr)_auto] items-start gap-1",
          )}
          data-work-log="true"
          data-work-log-compact={showHeader ? undefined : "true"}
        >
          <CornerSparkles />
          <VisualLayers target="toolCard" />
          <div
            className={cn(
              "flex flex-wrap items-center gap-x-2",
              showHeader ? "mb-1 px-0.5" : "order-last",
            )}
          >
            {showHeader ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <p className="text-2xs font-medium text-subtle-foreground">{groupLabel}</p>
                {effectiveFailuresOnly ? (
                  <span className="text-2xs text-muted-foreground">
                    {uiText("Failures only", undefined, undefined, uiLocale)}
                  </span>
                ) : expandable ? (
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {uiFormatNumber(total, {}, uiLocale)}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="ms-auto flex items-center gap-1">
              {effectiveFailuresOnly ? (
                <button
                  type="button"
                  className={control}
                  onClick={() => persistViewState(isExpanded, false)}
                >
                  {uiText("Show all", undefined, undefined, uiLocale)}
                </button>
              ) : expandable ? (
                <button
                  type="button"
                  className={cn(control, "inline-flex items-center gap-1")}
                  aria-expanded={isExpanded}
                  onClick={() => persistViewState(!isExpanded, false)}
                >
                  {isExpanded
                    ? uiText("Show less", undefined, undefined, uiLocale)
                    : hiddenCount
                      ? uiText("Show {value0} more", { value0: hiddenCount }, undefined, uiLocale)
                      : uiText("Show details", undefined, undefined, uiLocale)}
                  <ChevronRightIcon
                    aria-hidden="true"
                    className={cn(
                      "size-3 transition-transform duration-(--duration-fast) ease-out",
                      isExpanded ? "-rotate-90" : "rotate-90",
                    )}
                  />
                </button>
              ) : null}
              <WorkLogFilterMenu
                hasFailures={failures > 0}
                checked={effectiveFailuresOnly}
                onChange={(checked) => persistViewState(isExpanded, checked)}
              />
            </div>
          </div>
          {readerActive &&
          (reader.loading || reader.hasOlder || reader.error || reader.truncated) ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-0.5 pb-1.5 text-2xs text-subtle-foreground">
              {reader.error ? (
                <>
                  <span role="status">
                    {uiText("Could not load work history.", undefined, undefined, uiLocale)}
                  </span>
                  <button type="button" className={control} onClick={reader.retry}>
                    {uiText("Retry", undefined, undefined, uiLocale)}
                  </button>
                </>
              ) : reader.loading ? (
                <span role="status">{uiText("Loading…", undefined, undefined, uiLocale)}</span>
              ) : (
                <>
                  {reader.hasOlder ? (
                    <button type="button" className={control} onClick={reader.loadEarlier}>
                      {uiText("Load earlier", undefined, undefined, uiLocale)}
                    </button>
                  ) : null}
                  {reader.canExpandAll ? (
                    <button type="button" className={control} onClick={reader.expandAll}>
                      {uiText("Expand all", undefined, undefined, uiLocale)}
                    </button>
                  ) : null}
                </>
              )}
              {reader.truncated ? (
                <button type="button" className={control} onClick={reader.showRecent}>
                  {uiText("Recent", undefined, undefined, uiLocale)}
                </button>
              ) : null}
            </div>
          ) : null}
          {effectiveFailuresOnly && visibleEntries.length === 0 ? (
            reader.loading || reader.error ? null : (
              <p className="px-1 py-1 text-2xs text-subtle-foreground">
                {uiText("No failed entries.", undefined, undefined, uiLocale)}
              </p>
            )
          ) : (
            <IntentAwareWorkLogList
              key={effectiveFailuresOnly ? "failures" : isExpanded ? "expanded" : "collapsed"}
              bookmark={readerActive ? bookmark : undefined}
              bookmarkMode={effectiveFailuresOnly ? "failures" : "all"}
              autoExpandFailures={effectiveFailuresOnly && visibleEntries.length <= 3}
              entries={visibleEntries}
              scrollable={readerActive && visibleEntries.length > MAX_VISIBLE_WORK_LOG_ENTRIES}
              entering={readerActive}
              workspaceRoot={workspaceRoot}
            />
          )}
        </section>
      ) : null}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Leaf components
// ---------------------------------------------------------------------------

/** Keep the same control on clean and failed logs. The result of an agent's
 * individual attempt should never add a header or announce a chat error. */
function WorkLogFilterMenu(props: {
  readonly hasFailures: boolean;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const uiLocale = useUiLocale();
  const label = uiText("Filter work log", undefined, undefined, uiLocale);
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              aria-label={label}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="text-subtle-foreground hover:text-foreground"
                />
              }
            />
          }
        >
          <EllipsisIcon aria-hidden />
        </TooltipTrigger>
        <TooltipPopup>{label}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end">
        <MenuCheckboxItem
          closeOnClick
          disabled={!props.hasFailures}
          checked={props.checked}
          onCheckedChange={props.onChange}
        >
          {uiText("Failures only", undefined, undefined, uiLocale)}
        </MenuCheckboxItem>
      </MenuPopup>
    </Menu>
  );
}

const MAX_COLLAPSED_USER_MESSAGE_LINES = 8;
const MAX_COLLAPSED_USER_MESSAGE_LENGTH = 600;
const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;
const COLLAPSED_USER_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;

function shouldCollapseUserMessage(text: string): boolean {
  if (text.trim().length === 0) {
    return false;
  }

  return (
    text.length > MAX_COLLAPSED_USER_MESSAGE_LENGTH ||
    text.split("\n").length > MAX_COLLAPSED_USER_MESSAGE_LINES
  );
}

const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  text: string;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  footer?: ReactNode;
}) {
  const uiLocale = useUiLocale();

  const [expanded, setExpanded] = useState(false);
  const hasVisibleBody = props.text.trim().length > 0;
  const canCollapse = hasVisibleBody && shouldCollapseUserMessage(props.text);
  const isCollapsed = canCollapse && !expanded;

  return (
    <div>
      {hasVisibleBody ? (
        <div
          className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
          data-user-message-body="true"
          data-user-message-collapsed={isCollapsed ? "true" : "false"}
          data-user-message-collapsible={canCollapse ? "true" : "false"}
          data-user-message-fade={isCollapsed ? "true" : "false"}
          style={
            isCollapsed
              ? {
                  WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                  maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                }
              : undefined
          }
        >
          <UserMessageBody text={props.text} skills={props.skills} />
        </div>
      ) : null}
      {canCollapse || props.footer ? (
        <div
          className={cn(
            "mt-1.5 flex items-center gap-2",
            canCollapse && props.footer ? "justify-between" : "justify-end",
            !canCollapse &&
              props.footer &&
              "[@media(hover:hover)]:absolute [@media(hover:hover)]:right-3 [@media(hover:hover)]:-bottom-0.5 [@media(hover:hover)]:mt-0 [@media(hover:hover)]:translate-y-1/2",
            !canCollapse && props.footer && USER_MESSAGE_META_REVEAL_CLASS_NAME,
          )}
          data-user-message-footer="true"
        >
          {canCollapse ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              onClick={() => setExpanded((value) => !value)}
              className="-ml-1 h-6 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {expanded
                ? uiText("Show less", undefined, undefined, uiLocale)
                : uiText("Show full message", undefined, undefined, uiLocale)}
            </Button>
          ) : null}
          {props.footer ? (
            <div className="ml-auto flex items-center gap-2">{props.footer}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
}) {
  if (props.text.length === 0) {
    return null;
  }

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const range of findCafeSecretRanges(props.text)) {
    parts.push(
      <ChatInlineText
        key={`text:${cursor}`}
        text={props.text.slice(cursor, range.start)}
        skills={props.skills}
      />,
    );
    parts.push(
      <span key={`secret:${range.start}`} spellCheck={false}>
        {props.text.slice(range.start, range.end)}
      </span>,
    );
    cursor = range.end;
  }
  parts.push(
    <ChatInlineText key={`text:${cursor}`} text={props.text.slice(cursor)} skills={props.skills} />,
  );

  return (
    <div className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">
      {parts}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Structural sharing — reuse old row references when data hasn't changed
// so LegendList (and React) can skip re-rendering unchanged items.
// ---------------------------------------------------------------------------

/** Returns a structurally-shared copy of `rows`: for each row whose content
 *  hasn't changed since last call, the previous object reference is reused. */
function useStableRows(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  const prevState = useRef<StableMessagesTimelineRowsState>({
    byId: new Map<string, MessagesTimelineRow>(),
    result: [],
  });

  return useMemo(() => {
    const nextState = computeStableMessagesTimelineRows(rows, prevState.current);
    prevState.current = nextState;
    return nextState.result;
  }, [rows]);
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function formatWorkingTimerNow(startIso: string): string {
  return formatElapsed(startIso, new Date().toISOString()) ?? "0s";
}

function formatLiveMessageMetaNow(
  createdAt: string,
  durationStart: string | null | undefined,
  timestampFormat: TimestampFormat,
): string {
  const elapsed = durationStart ? formatElapsed(durationStart, new Date().toISOString()) : null;
  return formatMessageMeta(createdAt, elapsed, timestampFormat);
}

function formatMessageMeta(
  createdAt: string,
  duration: string | null,
  timestampFormat: TimestampFormat,
): string {
  if (!duration) return formatTimestamp(createdAt, timestampFormat);
  return uiText("{timestamp} • {duration}", {
    timestamp: formatTimestamp(createdAt, timestampFormat),
    duration,
  });
}

function workToneClass(tone: TimelineWorkEntry["tone"]): string {
  return tone === "info" ? "text-subtle-foreground" : "text-muted-foreground";
}

function workEntryPreview(
  workEntry: Pick<
    TimelineWorkEntry,
    | "detail"
    | "command"
    | "changedFiles"
    | "cafeMcp"
    | "webMcp"
    | "codexMcp"
    | "mcpProgress"
    | "itemType"
    | "savedPreview"
  >,
  workspaceRoot: string | undefined,
  failed: boolean,
) {
  // Show the live status in the compact row, including for MCP calls
  // whose ordinary preview is a file path or other structured label.
  if (!failed && workEntry.mcpProgress) return workEntry.mcpProgress;
  // The random MCP server suffix and raw IDs remain in hover details; the
  // compact row describes the action without repeating connection plumbing.
  if (workEntry.cafeMcp) return workEntry.cafeMcp.preview ?? null;
  if (workEntry.webMcp) return workEntry.webMcp.preview ?? null;
  if (workEntry.codexMcp) {
    if (workEntry.codexMcp.previewPath) {
      return formatWorkspaceRelativePath(workEntry.codexMcp.previewPath, workspaceRoot);
    }
    return workEntry.codexMcp.preview ?? null;
  }
  if (workEntry.command) return workEntry.command;
  // For a failed operation the generic detail may be a provider's output
  // summary. Keep it inside inspection. Saved rows have only a public preview.
  if (workEntry.detail && (!failed || workEntry.savedPreview)) {
    // A saved row has one text field. Shorten it the way its live row does.
    if (workEntry.savedPreview && workEntry.itemType === "command_execution")
      return compactCommandPreview(workEntry.detail, workspaceRoot);
    if (
      workEntry.savedPreview &&
      workEntry.itemType === "file_change" &&
      isAbsolutePath(workEntry.detail)
    )
      return formatWorkspaceRelativePath(workEntry.detail, workspaceRoot);
    return workEntry.detail;
  }
  if ((workEntry.changedFiles?.length ?? 0) === 0) return null;
  const [firstPath] = workEntry.changedFiles ?? [];
  if (!firstPath) return null;
  const displayPath = formatWorkspaceRelativePath(firstPath, workspaceRoot);
  return workEntry.changedFiles!.length === 1
    ? displayPath
    : uiText("{path} +{count} more", {
        path: displayPath,
        count: workEntry.changedFiles!.length - 1,
      });
}

function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

function workEntryIcon(workEntry: TimelineWorkEntry): LucideIcon {
  if (workEntry.requestKind === "command") return TerminalIcon;
  if (workEntry.requestKind === "terminal-input") return TerminalIcon;
  if (workEntry.requestKind === "file-read") return EyeIcon;
  if (workEntry.requestKind === "file-change") return SquarePenIcon;

  if (workEntry.itemType === "command_execution" || workEntry.command) {
    return TerminalIcon;
  }
  if (workEntry.itemType === "file_change" || (workEntry.changedFiles?.length ?? 0) > 0) {
    return SquarePenIcon;
  }
  if (workEntry.cafeMcp?.tool === "publish_visualization") return SparklesIcon;
  if (workEntry.codexMcp) {
    switch (workEntry.codexMcp.icon) {
      case "video":
        return FilmIcon;
      case "audio":
        return AudioLinesIcon;
      case "computer":
        return MonitorIcon;
      case "code":
        return TerminalIcon;
      case "globe":
        return GlobeIcon;
      case "memory":
        return SparklesIcon;
      case "page":
        return FileTextIcon;
      case "app":
        return WrenchIcon;
    }
  }
  if (workEntry.itemType === "web_search" || workEntry.webMcp) return GlobeIcon;
  if (workEntry.itemType === "image_view") return EyeIcon;
  if (workEntry.itemType === "image_generation") return ImageIcon;

  switch (workEntry.itemType) {
    case "mcp_tool_call":
      return WrenchIcon;
    case "dynamic_tool_call":
    case "collab_agent_tool_call":
      return HammerIcon;
  }

  if (workEntry.tone === "thinking") return BotIcon;
  if (workEntry.tone === "info" && !workEntryFailed(workEntry)) return CheckIcon;
  return ZapIcon;
}

function capitalizePhrase(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return value;
  }
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function openFileWithPreferredEditor(input: {
  readonly environmentId: EnvironmentId;
  readonly filePath: string;
  readonly workspaceRoot: string | undefined;
  readonly defaultEditor: DefaultEditorSelection;
  readonly availableEditors: ReadonlyArray<EditorId>;
}) {
  const absolutePath = resolveWorkspaceFilePath(input.filePath, input.workspaceRoot);
  if (!absolutePath) {
    return;
  }
  const api = readLocalApi();
  if (!api) {
    return;
  }
  if (!getLocalShellCapabilities(input.environmentId).canOpenLocalEditor) {
    void copyTextToClipboard(absolutePath).catch((error: unknown) => {
      console.warn("Failed to copy file path", error);
    });
    return;
  }
  const editor = resolveFileOpenEditor(input.defaultEditor, input.availableEditors);
  const opened = editor
    ? api.shell.openInEditor(absolutePath, editor)
    : api.shell.openPath(absolutePath);
  void opened.catch((error: unknown) => {
    console.warn("Failed to open file", error);
  });
}

function toolWorkEntryHeading(workEntry: TimelineWorkEntry): string {
  // Claude saves this title as "Command run"; its live row says "Ran command".
  if (
    workEntry.savedPreview &&
    workEntry.itemType === "command_execution" &&
    workEntry.label.startsWith("Command run")
  )
    return uiText("Ran command");
  if (workEntry.cafeMcp || workEntry.webMcp || workEntry.codexMcp)
    return workLogDisplayToolTitle(workEntry) ?? workEntry.label;
  if (workEntryFailed(workEntry)) {
    // A request to change a file need not have applied. A process exit,
    // however, is evidence that the command actually ran.
    if (workEntry.itemType === "file_change") return uiText("File edit");
    if (workEntry.itemType === "command_execution" && workEntry.exitCode !== undefined)
      return uiText("Ran command");
  }
  // Compaction's canonical title carries its observed lifecycle phase. A
  // localized summary must not replace that title or imply a terminal outcome
  // for a hydrated start whose latest turn metadata is unavailable.
  if (workEntry.itemType === "context_compaction" && workEntry.toolTitle) {
    return workLogDisplayToolTitle(workEntry) ?? workEntry.toolTitle;
  }
  if (workEntry.displayLabel) return workLogDisplayLabel(workEntry);
  if (workEntry.displayToolTitle) return workLogDisplayToolTitle(workEntry) ?? "";
  if (!workEntry.toolTitle) {
    return capitalizePhrase(normalizeCompactToolLabel(workEntry.label));
  }
  return capitalizePhrase(normalizeCompactToolLabel(workEntry.toolTitle));
}

const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: {
  count: number;
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
}) {
  return <OrdinaryWorkEntryRow {...props} />;
});

const OrdinaryWorkEntryRow = memo(function OrdinaryWorkEntryRow(props: {
  count?: number;
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
  autoExpandFailure?: boolean;
}) {
  const {
    activeThreadEnvironmentId,
    activeThreadId,
    timestampFormat,
    onProviderDiagnosticAction,
    onOpenPublicSummary,
  } = use(TimelineRowCtx);
  if (props.workEntry.providerDiagnostic)
    return (
      <ProviderDiagnosticWorkEntry
        diagnostic={props.workEntry.providerDiagnostic}
        {...(onProviderDiagnosticAction ? { onAction: onProviderDiagnosticAction } : {})}
        environmentId={activeThreadEnvironmentId}
        threadId={activeThreadId}
        turnId={props.workEntry.turnId ?? null}
        activityId={props.workEntry.id}
        createdAt={props.workEntry.createdAt}
        timestampFormat={timestampFormat}
      />
    );
  if (props.workEntry.turnConfiguration)
    return <TurnConfigurationWorkEntry configuration={props.workEntry.turnConfiguration} />;
  const publicSummary = props.workEntry.publicSummary;
  if (publicSummary) {
    const workEntry = props.workEntry;
    return (
      <ProviderSummaryWorkEntry
        summary={publicSummary}
        onPopOut={(trigger) => onOpenPublicSummary(workEntry, trigger)}
      />
    );
  }
  return <OrdinaryWorkEntryContent {...props} />;
});

const OrdinaryWorkEntryContent = memo(function OrdinaryWorkEntryContent(props: {
  count?: number;
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
  autoExpandFailure?: boolean;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const { workEntry, workspaceRoot } = props;
  const { activeThreadEnvironmentId, timestampFormat } = use(TimelineRowCtx);
  const defaultEditor = useSettings((settings) => settings.defaultEditor);
  const availableEditors = useServerAvailableEditors();
  const canOpenLocalEditor =
    getLocalShellCapabilities(activeThreadEnvironmentId).canOpenLocalEditor;
  const isFailed = workEntryFailed(workEntry);
  const computerAction =
    workEntry.codexMcp?.action === "computer_use" &&
    workEntry.codexMcp.state !== "failed" &&
    !isFailed;
  const runningComputer = computerAction && workEntry.codexMcp?.state === "running";
  const icon = createElement(workEntryIcon(workEntry), {
    className: cn("size-3", runningComputer && "text-status-running"),
    "aria-hidden": true,
  });
  const toolHeading = uiPresentation.toolWorkEntryHeading(workEntry);
  const caption = computerAction ? workEntry.codexMcp?.preview : undefined;
  const heading = caption ?? toolHeading;
  const repeats = props.count && props.count > 1 ? props.count : undefined;
  const actionLabel = repeats
    ? uiText(
        "{action} · {count, plural, one {# action} other {# actions}}",
        { action: heading, count: repeats },
        undefined,
        uiLocale,
      )
    : heading;
  const rawPreview = uiPresentation.workEntryPreview(workEntry, workspaceRoot, isFailed);
  const preview =
    caption ||
    (rawPreview &&
      normalizeCompactToolLabel(rawPreview).toLowerCase() ===
        normalizeCompactToolLabel(heading).toLowerCase())
      ? null
      : rawPreview;
  const rawCommand = workEntryRawCommand(workEntry);
  const headingClass = cn(
    "truncate leading-5",
    rawCommand || computerAction ? "text-xs" : "text-2xs",
    runningComputer ? "text-foreground" : workToneClass(workEntry.tone),
  );
  const displayText = preview ? `${heading} - ${preview}` : actionLabel;
  const inspectionText = computerAction
    ? caption
      ? `${toolHeading} - ${actionLabel}`
      : actionLabel
    : (workEntry.cafeMcp || workEntry.webMcp || workEntry.codexMcp) && workEntry.detail
      ? `${heading} - ${workEntry.detail}`
      : displayText;
  const hasChangedFiles = (workEntry.changedFiles?.length ?? 0) > 0;
  const previewIsChangedFiles = hasChangedFiles && !workEntry.command && !workEntry.detail;
  const primaryChangedFile = workEntry.changedFiles?.[0] ?? null;
  const canOpenPrimaryChangedFile =
    primaryChangedFile !== null &&
    resolveWorkspaceFilePath(primaryChangedFile, workspaceRoot) !== null;
  const openResolvedFile = useCallback(
    (filePath: string) =>
      openFileWithPreferredEditor({
        environmentId: activeThreadEnvironmentId,
        filePath,
        workspaceRoot,
        defaultEditor,
        availableEditors,
      }),
    [activeThreadEnvironmentId, availableEditors, defaultEditor, workspaceRoot],
  );
  // Paths named in the command/detail are already visible in its text, so
  // they no longer repeat as chips; the open/copy action stays available from
  // one revealed control. Changed files that are also listed below are skipped.
  const commandPathTokens = useMemo(() => {
    // A saved preview can end in the middle of a path. Offer no file from it.
    if (workEntry.savedPreview) return [];
    const changed = new Set(workEntry.changedFiles ?? []);
    return extractOpenablePathTokensFromFields(
      [workEntry.command, rawCommand, workEntry.detail],
      workspaceRoot,
    ).filter((filePath) => !changed.has(filePath));
  }, [
    rawCommand,
    workEntry.changedFiles,
    workEntry.command,
    workEntry.detail,
    workEntry.savedPreview,
    workspaceRoot,
  ]);
  const openVerb = canOpenLocalEditor ? "Open" : "Copy";
  const extraChangedFiles = workEntry.changedFiles?.slice(1) ?? [];
  if (workEntry.commandInspection) {
    return (
      <div className="group/work-row flex min-w-0 items-start gap-1">
        <div className="min-w-0 flex-1">
          <ClaudeCommandWorkEntry
            inspection={workEntry.commandInspection}
            exitCode={workEntry.exitCode}
            timestampFormat={timestampFormat}
            workspaceRoot={workspaceRoot}
            {...(props.autoExpandFailure !== undefined
              ? { defaultExpanded: props.autoExpandFailure }
              : {})}
          />
        </div>
        {commandPathTokens.length > 0 ? (
          <div className="pt-1">
            <WorkEntryOpenPaths
              paths={commandPathTokens}
              workspaceRoot={workspaceRoot}
              openVerb={openVerb}
              onOpen={openResolvedFile}
            />
          </div>
        ) : null}
      </div>
    );
  }
  const changedFilesChips =
    primaryChangedFile !== null ? (
      // The row already describes the change, so list one file and fold the
      // rest behind "+N more" (each still opens from that menu).
      <div className="mt-1 flex flex-wrap items-center gap-1 pl-6">
        <ChangedFileChip
          entryId={workEntry.id}
          filePath={primaryChangedFile}
          workspaceRoot={workspaceRoot}
          openVerb={openVerb}
          onOpen={openResolvedFile}
        />
        {extraChangedFiles.length > 0 ? (
          <Menu>
            <MenuTrigger
              className="focus-ring rounded-sm px-1 text-2xs text-subtle-foreground transition-colors duration-(--duration-fast) hover:text-foreground"
              data-work-log-more-files="true"
              aria-label={uiText(
                "{count, plural, one {# more changed file} other {# more changed files}}",
                { count: extraChangedFiles.length },
                undefined,
                uiLocale,
              )}
            >
              {uiText("+{count} more", { count: extraChangedFiles.length }, undefined, uiLocale)}
            </MenuTrigger>
            <MenuPopup align="start" className="max-w-[min(32rem,calc(100vw-2rem))]">
              {extraChangedFiles.map((filePath) => {
                const displayPath = formatWorkspaceRelativePath(filePath, workspaceRoot);
                const canOpenFile = resolveWorkspaceFilePath(filePath, workspaceRoot) !== null;
                return (
                  <MenuItem
                    key={`${workEntry.id}:more:${filePath}`}
                    disabled={!canOpenFile}
                    className="font-mono text-2xs"
                    onClick={() => openResolvedFile(filePath)}
                  >
                    <span className="truncate">{displayPath}</span>
                  </MenuItem>
                );
              })}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
    ) : null;
  // Saved preview text can be truncated. Only a full row can show the result.
  if (isFailed && !workEntry.savedPreview) {
    const trimmedDetail = workEntry.detail?.trim();
    const distinctDetail =
      trimmedDetail &&
      trimmedDetail !== workEntry.command?.trim() &&
      trimmedDetail !== rawCommand?.trim() &&
      trimmedDetail !== workEntry.failureDetail?.trim()
        ? trimmedDetail
        : null;
    const displayCommand = workEntry.command ?? rawCommand;
    return (
      <div className="group/work-row min-w-0">
        <div className="flex min-w-0 items-start gap-1">
          <div className="min-w-0 flex-1">
            <InspectableWorkEntry
              kind="work-failure"
              {...(props.autoExpandFailure !== undefined
                ? { defaultExpanded: props.autoExpandFailure }
                : {})}
              icon={icon}
              accessibleLabel={displayText}
              heading={
                <span className={cn("min-w-0 flex-1", headingClass)}>
                  {heading}
                  {preview ? <span className="text-subtle-foreground"> - {preview}</span> : null}
                </span>
              }
            >
              {displayCommand ? (
                <section aria-label={uiText("Command", undefined, undefined, uiLocale)}>
                  <p className="mb-1 text-2xs">
                    {uiText("Command", undefined, undefined, uiLocale)}
                  </p>
                  <pre
                    className="font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere"
                    data-work-failure-command="true"
                  >
                    {displayCommand}
                  </pre>
                </section>
              ) : null}
              <section aria-label={uiText("Failure details", undefined, undefined, uiLocale)}>
                <p className="mb-1 text-2xs">
                  {uiText("Failure details", undefined, undefined, uiLocale)}
                </p>
                {distinctDetail ? (
                  <p
                    className="whitespace-pre-wrap wrap-break-word"
                    data-work-failure-summary="true"
                  >
                    {distinctDetail}
                  </p>
                ) : null}
                {workEntry.failureDetail ? (
                  <pre
                    className={cn(
                      "font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere",
                      distinctDetail && "mt-1",
                    )}
                    data-work-failure-detail="true"
                  >
                    {workEntry.failureDetail}
                  </pre>
                ) : !distinctDetail ? (
                  <p>{uiText("No failure details recorded.", undefined, undefined, uiLocale)}</p>
                ) : null}
                {workEntry.failureDetailTruncated ? (
                  <p className="mt-1 text-2xs">
                    {uiText(
                      "Output truncated to the retained preview.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </p>
                ) : null}
              </section>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-2xs tabular-nums">
                <span data-work-failure-status="true">
                  {uiText("Failed", undefined, undefined, uiLocale)}
                </span>
                {workEntry.exitCode !== undefined && workEntry.exitCode !== 0 ? (
                  <span data-work-failure-exit-code="true">
                    {uiText("Exit code {code}", { code: workEntry.exitCode }, undefined, uiLocale)}
                  </span>
                ) : null}
              </div>
            </InspectableWorkEntry>
          </div>
          {commandPathTokens.length > 0 ? (
            <div className="pt-1">
              <WorkEntryOpenPaths
                paths={commandPathTokens}
                workspaceRoot={workspaceRoot}
                openVerb={openVerb}
                onOpen={openResolvedFile}
              />
            </div>
          ) : null}
        </div>
        {hasChangedFiles ? changedFilesChips : null}
      </div>
    );
  }
  const rowContent = (
    <>
      <div className="flex items-center gap-2 transition-[opacity,translate] duration-200">
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          {icon}
        </span>
        <div className="min-w-0 flex-1 overflow-hidden">
          {rawCommand ? (
            <div className="max-w-full">
              <p className={headingClass}>
                {heading}
                {preview && (
                  <Tooltip>
                    <TooltipTrigger
                      closeDelay={0}
                      delay={75}
                      render={
                        <span className="max-w-full cursor-default text-subtle-foreground transition-colors hover:text-muted-foreground hover:underline focus-visible:text-muted-foreground focus-visible:underline group-hover/file-open:underline group-focus-visible/file-open:underline underline-offset-2">
                          {" "}
                          - {preview}
                        </span>
                      }
                    />
                    <TooltipPopup
                      align="start"
                      className="max-w-[min(56rem,calc(100vw-2rem))] px-0 py-0"
                      side="top"
                    >
                      <div className="max-w-[min(56rem,calc(100vw-2rem))] overflow-x-auto px-1.5 py-1 font-mono text-2xs leading-4 whitespace-nowrap">
                        {rawCommand}
                      </div>
                    </TooltipPopup>
                  </Tooltip>
                )}
              </p>
            </div>
          ) : (
            <Tooltip>
              <TooltipTrigger
                className="flex min-w-0 w-full items-center gap-1.5 text-left"
                aria-label={runningComputer ? inspectionText : displayText}
              >
                <p className={headingClass}>
                  {heading}
                  {preview && (
                    <span className="text-subtle-foreground group-hover/file-open:underline group-focus-visible/file-open:underline underline-offset-2">
                      {" "}
                      - {preview}
                    </span>
                  )}
                </p>
                {repeats ? (
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-2xs tabular-nums text-subtle-foreground"
                  >
                    {uiText("×{count}", { count: repeats }, undefined, uiLocale)}
                  </span>
                ) : null}
              </TooltipTrigger>
              <TooltipPopup className="max-w-[min(720px,calc(100vw-2rem))]">
                <p className="whitespace-pre-wrap wrap-break-word text-xs leading-5">
                  {inspectionText}
                </p>
              </TooltipPopup>
            </Tooltip>
          )}
        </div>
        {commandPathTokens.length > 0 ? (
          <WorkEntryOpenPaths
            paths={commandPathTokens}
            workspaceRoot={workspaceRoot}
            openVerb={openVerb}
            onOpen={openResolvedFile}
          />
        ) : null}
      </div>
      {hasChangedFiles && !previewIsChangedFiles ? changedFilesChips : null}
    </>
  );

  if (canOpenPrimaryChangedFile && previewIsChangedFiles) {
    return (
      <button
        className="group/file-open block w-full rounded-lg px-1 py-1 text-left transition-colors duration-(--duration-fast) hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => openResolvedFile(primaryChangedFile)}
        title={
          openVerb === "Open"
            ? uiText(
                "Open {path}",
                {
                  path: formatWorkspaceRelativePath(primaryChangedFile, workspaceRoot),
                },
                undefined,
                uiLocale,
              )
            : uiText(
                "Copy {path}",
                {
                  path: formatWorkspaceRelativePath(primaryChangedFile, workspaceRoot),
                },
                undefined,
                uiLocale,
              )
        }
        type="button"
      >
        {rowContent}
      </button>
    );
  }

  return <div className="group/work-row rounded-lg px-1 py-1">{rowContent}</div>;
});

const ChangedFileChip = memo(function ChangedFileChip(props: {
  readonly entryId: string;
  readonly filePath: string;
  readonly workspaceRoot: string | undefined;
  readonly openVerb: "Open" | "Copy";
  readonly onOpen: (filePath: string) => void;
}) {
  const uiLocale = useUiLocale();

  const displayPath = formatWorkspaceRelativePath(props.filePath, props.workspaceRoot);
  const canOpenFile = resolveWorkspaceFilePath(props.filePath, props.workspaceRoot) !== null;
  return (
    <button
      key={`${props.entryId}:${props.filePath}`}
      data-work-log-path-pill="changed-file"
      className={cn(
        "max-w-full rounded-sm border border-border-subtle bg-background px-1.5 py-0.5 text-left font-mono text-2xs text-muted-foreground break-words",
        canOpenFile
          ? "cursor-pointer transition-colors duration-(--duration-fast) hover:border-primary/45 hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:underline underline-offset-2"
          : "cursor-default",
      )}
      disabled={!canOpenFile}
      onClick={(event) => {
        event.stopPropagation();
        props.onOpen(props.filePath);
      }}
      title={
        canOpenFile
          ? props.openVerb === "Open"
            ? uiText("Open {path}", { path: displayPath }, undefined, uiLocale)
            : uiText("Copy {path}", { path: displayPath }, undefined, uiLocale)
          : displayPath
      }
      type="button"
    >
      {displayPath}
    </button>
  );
});

/**
 * Hover/focus-revealed open (or copy, without a local editor) action for the
 * workspace paths a command names. One path opens directly; several open
 * from a menu. Always visible on devices without hover.
 */
const WorkEntryOpenPaths = memo(function WorkEntryOpenPaths(props: {
  readonly paths: ReadonlyArray<string>;
  readonly workspaceRoot: string | undefined;
  readonly openVerb: "Open" | "Copy";
  readonly onOpen: (filePath: string) => void;
}) {
  const uiLocale = useUiLocale();

  const revealClassName =
    "focus-ring inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground opacity-0 transition-[opacity,color] duration-(--duration-fast) hover:text-foreground focus-visible:opacity-100 group-hover/work-row:opacity-100 data-[popup-open]:opacity-100 [@media(hover:none)]:opacity-100";
  const [singlePath] = props.paths;
  if (props.paths.length === 1 && singlePath !== undefined) {
    const displayPath = formatWorkspaceRelativePath(singlePath, props.workspaceRoot);
    const label =
      props.openVerb === "Open"
        ? uiText("Open {path}", { path: displayPath }, undefined, uiLocale)
        : uiText("Copy {path}", { path: displayPath }, undefined, uiLocale);
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className={revealClassName}
              aria-label={label}
              data-work-log-open-path="true"
              onClick={(event) => {
                event.stopPropagation();
                props.onOpen(singlePath);
              }}
            />
          }
        >
          <ExternalLinkIcon aria-hidden="true" className="size-3" />
        </TooltipTrigger>
        <TooltipPopup className="font-mono text-2xs">{label}</TooltipPopup>
      </Tooltip>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        className={revealClassName}
        aria-label={
          props.openVerb === "Open"
            ? uiText("Open a file from this command", undefined, undefined, uiLocale)
            : uiText("Copy a file from this command", undefined, undefined, uiLocale)
        }
        data-work-log-open-path="true"
      >
        <ExternalLinkIcon aria-hidden="true" className="size-3" />
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-[min(32rem,calc(100vw-2rem))]">
        {props.paths.map((filePath) => (
          <MenuItem
            key={filePath}
            className="font-mono text-2xs"
            onClick={() => props.onOpen(filePath)}
          >
            <span className="truncate">
              {formatWorkspaceRelativePath(filePath, props.workspaceRoot)}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
});

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  deriveEarlierWorkLogEntries,
  deriveHistoricalWorkLogDisplayState,
  deriveSubagentWorkEntries,
  deriveWorkLogEntries,
  formatElapsed,
  formatLiveMessageMetaNow,
  formatMessageMeta,
  formatWorkingTimerNow,
  toolWorkEntryHeading,
  workEntryPreview,
};
