import { PluginViews } from "~/renderPlugins/PluginViews";
import { VisualLayers, useVisualSignals, usePluginLayout } from "~/renderPlugins/useRenderSlot";
import { deriveTurnActivity, useCompactionPulse } from "~/renderPlugins/turnActivity";
import { useQuotaWarning } from "~/renderPlugins/quotaWarning";
import { visualState } from "~/renderPlugins/visualState";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { DeskFocusButton } from "./desk/DeskFocusButton";
import { uiText } from "@cafecode/shared/i18n";
import {
  type ApprovalRequestId,
  type ClientOrchestrationCommand,
  DEFAULT_MODEL,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  FollowUpQueueItemId,
  IsoDateTime,
  type DesktopRendererDebugSnapshot,
  isProviderDriverKind,
  providerSupportsConversationRollback,
  MessageId,
  CommandId,
  EventId,
  type ModelSelection,
  type ProviderApprovalDecision,
  type ProviderInteractionResponse,
  ProviderInstanceId,
  type ServerProvider,
  type ScopedThreadRef,
  type ThreadId,
  type TurnId,
  OrchestrationThreadActivity,
  ProviderInteractionMode,
  ProviderDriverKind,
  RuntimeMode,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type SubagentLimits,
  SubagentRuntimeId,
  type UploadChatAttachment as OrchestrationUploadChatAttachment,
} from "@cafecode/contracts";
import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@cafecode/client-runtime";
import {
  applyClaudePromptEffortPrefix,
  createModelSelection,
  resolvePromptInjectedEffort,
  modelAcceptsImages,
  UNSUPPORTED_MODEL_IMAGES_MESSAGE,
} from "@cafecode/shared/model";

import { truncate } from "@cafecode/shared/String";
import {
  type CafeSecretPreparation,
  type CafeSecretSendIssue,
  prepareCafeSecretAnswersForSend,
  needsCafeSecretAdmission,
  prepareCafeSecretsForSend,
} from "../cafeSecrets/cafeSecretsClient";
import { escapeCafeSecretSyntax } from "@cafecode/shared/cafeSecrets";
import { formatCodexAsyncQuestionAnswer } from "@cafecode/shared/codexAsyncQuestions";
import { cafeSecretIssueMessage } from "../cafeSecrets/feedback";
import { CLAUDE_SHORTER_CONTINUATION_PROMPT } from "@cafecode/shared/claudeResponseLimits";
import { Debouncer } from "@tanstack/react-pacer";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { useNavigate } from "@tanstack/react-router";
import { hasAcpMarkdownNeighbor } from "../lib/acpAssistantMarkdown";
import { supportsStandaloneChats } from "../lib/standaloneChats";
import { readWorkspaceEnvironmentDescriptor } from "../environments/workspace";
import {
  getSavedEnvironmentRuntimeState,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime/catalog";
import {
  inheritedInstanceSubagentPolicy,
  deriveSubagentConcurrencyPresentation,
} from "../subagentConcurrency";
import {
  codexPostTurnPreference,
  deriveCodexContextWindowPresentation,
  inheritedCodexContextWindowOverride,
  requestedCodexAutoCompactTokenLimit,
} from "../codexContextWindow";
import { useShallow } from "zustand/react/shallow";
import { useDesktopDebugEnabled } from "~/lib/desktopDebugState";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { getWsConnectionStatus, useWsConnectionStatus } from "../rpc/wsConnectionState";
import { providerSkillsScopeRevision } from "./chat/useProviderSkills";
import { useProviderQuota, type ProviderQuotaContext } from "./chat/useProviderQuota";
import { geminiQuotaTarget } from "./chat/useGeminiQuotaRefresh";
import { claudeChatQuotaScope, selectedQuotaDriver } from "../lib/claudeSessionQuota";
import { readEnvironmentApi } from "../environmentApi";
import { deskGroupForView, deskTabKey } from "../deskModel";
import { sortThreads } from "../lib/threadSort";
import { ChatReferenceContext } from "./chat/ChatReference";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import { useDeskStore } from "../deskStore";
import { beginAstreaSubmission, flushAstreaDraft } from "../astreaDrafts";
import { astreaContentScope, useAstreaViewerGeneration } from "../astreaPrivacy";
import { getWorkspaceServerConfig } from "../environments/workspaceApi";
import { MessageForkDialog } from "./chat/MessageForkDialog";
import { useThreadVisualizations } from "./visualizations/useThreadVisualizations";
import {
  readInlineVisualizationPoolDiagnostics,
  useVisualizationScope,
} from "./visualizations/VisualizationViewerProvider";
import { isElectron } from "../env";
import { useMacDesktopTitlebar } from "../hooks/useMacDesktopTitlebar";
import { readLocalApi } from "../localApi";
import {
  collapseExpandedComposerCursor,
  parseComposerCompactionCommand,
  parseStandaloneComposerGoalCommand,
} from "../composer-logic";
import {
  deriveCompletionDividerAfterEntryId,
  derivePendingApprovals,
  derivePendingUserInputs,
  derivePhase,
  deriveTimelineEntries,
  deriveFailedUserMessageIds,
  deriveHistoricalWorkLogSummaries,
  deriveActiveWorkStartedAt,
  deriveActivePlanState,
  findSidebarProposedPlan,
  deriveActiveSubagentWorkEntries,
  deriveWorkLogEntries,
  deriveSubagentWorkEntries,
  isLatestTurnSettled,
  type WorkLogEntry,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import {
  buildPendingUserInputResponse,
  derivePendingUserInputProgress,
  setPendingUserInputCustomAnswer,
  skipPendingUserInputQuestion,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
  type PendingUserInputResponse,
} from "../pendingUserInput";
import {
  selectProjectByRef,
  selectProjectsForEnvironment,
  selectSnoozedUserInputRequestIds,
  selectThreadByRef,
  selectThreadsForEnvironment,
  selectThreadDetailHydratedByRef,
  selectSidebarThreadSummaryByRef,
  useStore,
} from "../store";
import { createProjectSelectorByRef, createThreadSelectorByRef } from "../storeSelectors";
import { useUiStateStore } from "../uiStateStore";
import {
  DEFAULT_RUNTIME_MODE,
  type ChatAttachment,
  type ChatMessage,
  type SessionPhase,
  type Thread,
  type TurnDiffSummary,
} from "../types";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useHasOnScreenKeyboard, useIsMobile, useMediaQuery } from "../hooks/useMediaQuery";
import { useHorizontalCanvasSwipe } from "../hooks/useTouchGestures";
import { triggerHaptic } from "../lib/haptics";
import { useOptionalSidebar } from "./ui/sidebar";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { deriveLatestContextWindowSnapshot } from "../lib/contextWindow";
import { accountQuotaStatus, shouldSurfaceProviderAccountRateLimits } from "../lib/codexRateLimits";
import { resolveShortcutCommand } from "../keybindings";
import PlanSidebar from "./PlanSidebar";
import { ChatFileArea } from "./chat/ChatFileArea";
import { ResizableRightPanel } from "./ResizableRightPanel";
import { deriveChatActivityPresentation } from "./chat/chatActivity";
import { deriveTurnCompletionSummary } from "./chat/turnCompletion";
import { isLiveWorkRuntimeCurrent } from "@cafecode/shared/liveWork";
import { backgroundWorkStopCommand, backgroundWorkStopOwner } from "../backgroundWorkStop";
import { CodexRecoveryNotice, SessionRail } from "./chat/SessionRail";
import {
  acceptPreparationStop,
  connectingStopCommand,
  connectingStopOwner,
  deriveCodexRecoveryPresentation,
  finishStopReservation,
  preparationStopCommand,
  preparationStopOwner,
  samePreparationStopIntent,
  type PreparationStopOwner,
} from "../codexRecovery";
import { ComposerAsyncQuestionsPanel } from "./chat/ComposerAsyncQuestionsPanel";
import { persistExactAsyncQuestionAnswer, type AsyncQuestion } from "./chat/asyncQuestions";
import { TriangleAlertIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { toastManager } from "./ui/toast";
import { newCommandId, newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import {
  claimMessageFork,
  messageForkAdmissionKey,
  useMessageForkAdmission,
} from "../lib/messageForkAdmission";
import { getProviderModelCapabilities, resolveSelectableProvider } from "../providerModels";
import {
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
  resolveComposerProviderInstance,
  resolveProviderDriverKindForInstanceSelection,
} from "../providerInstances";
import { useSettings } from "../hooks/useSettings";
import { getWsConnectionDiagnostics } from "../rpc/wsConnectionState";
import { getUsageStatsDetailDiagnostics } from "./stats/usageStatsDetailResource";
import { getDictationDiagnosticSnapshot } from "../dictation/diagnostics";
import { resolveAppModelSelectionForInstance } from "../modelSelection";
import {
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  canReconcileComposerModelSelectionWithSession,
  deriveEffectiveComposerModelState,
  useComposerDraftStore,
  flushComposerDraftPersistence,
  type DraftId,
} from "../composerDraftStore";
import {
  ChatComposer,
  type ChatComposerHandle,
  type FollowUpQueueViewItem,
  type SteeringFollowUpViewItem,
} from "./chat/ChatComposer";
import { ChatFileDropZone } from "./chat/ChatFileDropZone";
import { getComposerProviderState, getComposerTraitModels } from "./chat/composerProviderState";
import { useComposerOutboxState, type OutboxReservation } from "../composerOutbox";
import {
  readyComposerFiles,
  composerFileFromAttachment,
  type ComposerFileAttachment,
} from "../attachments/composerFiles";
import {
  needsImageStreaming,
  validateComposerAttachmentsForProvider,
} from "../attachments/providerImagePolicy";
import {
  createFollowUpQueuePersistence,
  type FollowUpQueueClaim,
} from "./chat/followUpQueuePersistence";
import {
  createQueuedFollowUpFeedback,
  formatQueuedFollowUpFeedback,
  queuedFollowUpFeedbackTone,
} from "./chat/queuedFollowUpFeedback";
import {
  canAutoStartQueuedFollowUpTurn,
  canDispatchRunningQueuedFollowUp,
  canExpandQueuedFollowUpText,
  canStartQueuedFollowUpTurn,
  canSteerMuseToThread,
  canSteerPriorityToSession,
  decideQueuedFollowUpAction,
  decideFollowUpDelivery,
  hasQueuedFollowUpDispatchBeenObserved,
  isLiveSteerAvailableForThread,
  previewQueuedFollowUpText,
  queuedFollowUpActionLabel,
  queuedFollowUpActionTitle,
  rekeyQueuedFollowUpsForActiveThread,
  selectQueuedFollowUpDispatchCandidate,
} from "./chat/followUpQueue";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { MessagesTimeline } from "./chat/MessagesTimeline";
import { ScrollToBottomControl } from "./chat/ScrollToBottomControl";
import type { SubagentDetailSelection } from "./chat/SubagentDetailView";
import { useTaskAtriumStore } from "./atrium/taskAtriumStore";
import {
  isTimelineScrolledToEnd,
  measureTimelineCurrentMessagePosition,
  resolveTimelineCurrentMessageTopTarget,
  resolveTimelineScrollControlMode,
  shouldPreserveTimelineScrollReviewIntent,
} from "./chat/MessagesTimeline.helpers";
import { ChatHeader } from "./chat/ChatHeader";
import { type ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import {
  ThreadGoalDialog,
  type ThreadGoalDialogMode,
  type ThreadGoalSetPatch,
} from "./chat/ThreadGoalControl";
import { NoActiveThreadState } from "./NoActiveThreadState";
import { ProviderStatusBanner } from "./chat/ProviderStatusBanner";
import { ThreadErrorBanner } from "./chat/ThreadErrorBanner";
import {
  captureClaudeResponseLimitFailure,
  isClaudeContinuationDraftEmpty,
  isClaudeResponseLimitFailureCurrent,
} from "./chat/claudeResponseLimitRecovery";
import { useThreadActions } from "../hooks/useThreadActions";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import {
  buildLocalDraftThread,
  canRetryLegacyCodexRootCompletion,
  collectUserMessageBlobPreviewUrls,
  createLocalDispatchSnapshot,
  deriveRetryableSteerReplayCandidates,
  deriveSteeringDeliveryStatus,
  deriveComposerSendState,
  doesGeminiSteerReceiptMatchPending,
  doesSteerFailureActivityMatchPending,
  doesSteerActivityMatchPendingAttempt,
  doesRetryableSteerFailureMatchPendingAttempt,
  doesSteerProcessingActivityMatchPending,
  doesClaudeSteerProcessingActivityMatchPending,
  hasServerAcknowledgedLocalDispatch,
  isSteerProcessingActivityTimely,
  type LocalDispatchSnapshot,
  type LegacyRootCompletionRetry,
  cloneComposerImageForRetry,
  mergePendingSteerSnapshotsForInterruptedTurn,
  readDeliveredSteerMessageId,
  readRecoveredSteerMessageId,
  readFileAsDataUrl,
  readSteerProcessingMessageId,
  readSettledSteerReceipt,
  restoreCanonicalRetryImages,
  resolveFollowUpQueuePhase,
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
  shouldResolvePendingSteerDispatch,
  shouldBackpressurePendingSteerDispatch,
  shouldWriteThreadErrorToCurrentServerThread,
} from "./ChatView.logic";
import { useSteerReceipts } from "./chat/useSteerReceipts";
import { useComposerHandleContext } from "../composerHandleContext";
import type { ProviderDiagnosticAction } from "../providerDiagnostic";
import type { TimelineViewPosition } from "./chat/timelineViewState";
import {
  useChatPane,
  useChatPaneQueueOwnership,
  useChatPaneResource,
  useChatPaneSharedState,
  useHasSharedChatRuntime,
} from "../chatPaneContext";
import {
  useServerAvailableEditors,
  getServerConfig,
  useServerConfig,
  useServerTerminal,
} from "~/rpc/serverState";
import { useDeviceKeybindings } from "~/hooks/deviceKeybindingsState";
import {
  buildServerFollowUpEnqueueAttachments,
  buildServerFollowUpUpdateAttachments,
  composerImagesFromQueuedFollowUp,
  filesFromQueuedFollowUp,
  formatServerFollowUpBlockedReason,
  serverFollowUpBlockedTone,
  supportsServerFollowUpQueue,
} from "../lib/serverFollowUpQueue";
import {
  describeSendFailureMessage,
  describePolicyDenial,
  LocalChatActionError,
  isIndeterminateTransportError,
  sanitizeThreadErrorMessage,
  sendFailureHasDedicatedControl,
} from "~/rpc/transportError";
import { retainThreadDetailSubscription } from "../environments/runtime/service";
import { requireEnvironmentConnection } from "../environments/runtime";
import { ProviderUsageResetButton } from "./ProviderUsageResetButton";
import { RightPanelSheet } from "./RightPanelSheet";
import { deriveDebugWaitReasons } from "./chat/debugWaitReasons";
import { summarizeProviderDebugFleet } from "./chat/providerDebugSummary";
import {
  summarizeTimelineScrollMetrics,
  type TimelineScrollDebugEvent,
  type TimelineScrollDebugEventInput,
  type TimelineScrollDebugSnapshot,
} from "./chat/timelineScrollDebug";
import {
  buildVersionMismatchDismissalKey,
  dismissVersionMismatch,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
} from "../versionSkew";

import {
  DEBUG_SNAPSHOT_VERSION,
  DEBUG_RECENT_MESSAGE_LIMIT,
  DEBUG_RECENT_ACTIVITY_LIMIT,
  DEBUG_RECENT_RUNTIME_EVENT_LIMIT,
  DEBUG_INTERESTING_THREAD_LIMIT,
  DEBUG_THREAD_DETAIL_MESSAGE_LIMIT,
  DEBUG_THREAD_DETAIL_ACTIVITY_LIMIT,
  DEBUG_RENDERER_HEARTBEAT_INTERVAL_MS,
  DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS,
  DEBUG_TIMELINE_SCROLL_EVENT_LIMIT,
  readDebugRecord,
  readDebugString,
  threadHasActiveContextCompaction,
  countBy,
  roundDebugMs,
  summarizeDebugMessage,
  summarizeDebugActivity,
  summarizeDebugTurnDiff,
  summarizeDebugThreadLifecycle,
  summarizeDebugThreadPerformance,
  summarizeDebugNotableThread,
} from "./chat/chatDebugSummary";

// Recognize old saved messages when restoring retries; new image-only messages use empty text.
const LEGACY_IMAGE_ONLY_BOOTSTRAP_PROMPT =
  "[User attached one or more images without additional text. Respond using the conversation context and the attached image(s).]";
const FILE_ONLY_BOOTSTRAP_PROMPT =
  "[User attached files without additional text. Use the conversation context and the attached file copies.]";

function normalizeRevertedMessagePromptText(message: ChatMessage): string {
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  if (
    hasAttachments &&
    (message.text === FILE_ONLY_BOOTSTRAP_PROMPT ||
      message.text === LEGACY_IMAGE_ONLY_BOOTSTRAP_PROMPT)
  ) {
    return "";
  }
  return message.text;
}
const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
const EMPTY_PROPOSED_PLANS: Thread["proposedPlans"] = [];
const TIMELINE_USER_SCROLL_INTENT_SETTLE_MS = 250;
const TIMELINE_PROGRAMMATIC_REVIEW_SETTLE_MS = 1_000;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

interface ThreadGoalDialogRequest {
  readonly open: boolean;
  readonly revision: number;
  readonly mode: ThreadGoalDialogMode;
  readonly seedObjective: string | null;
  readonly confirmReplacement: boolean;
}

const CLOSED_THREAD_GOAL_DIALOG: ThreadGoalDialogRequest = {
  open: false,
  revision: 0,
  mode: "summary",
  seedObjective: null,
  confirmReplacement: false,
};

const EMPTY_PROVIDERS: ServerProvider[] = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_ADDITIONAL_WORKSPACE_ROOTS: ReadonlyArray<string> = [];
const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};
const EMPTY_FOLLOW_UP_QUEUE: FollowUpQueueItem[] = [];
const EMPTY_WORKSPACE_THREAD_IDS: ReadonlyArray<ThreadId> = [];
const EMPTY_WATCHED_THREADS: ReadonlyArray<Thread | undefined> = [];
const FOLLOW_UP_QUEUE_WATCHDOG_INTERVAL_MS = 1000;
type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connectionState: "connecting" | "disconnected" | "error";
};

function readComposerHandle(
  composerRef: RefObject<ChatComposerHandle | null>,
): ChatComposerHandle | null {
  return composerRef.current;
}

type ThreadPlanCatalogEntry = Pick<Thread, "id" | "proposedPlans">;

function useThreadPlanCatalog(
  environmentId: EnvironmentId,
  threadIds: readonly ThreadId[],
): ThreadPlanCatalogEntry[] {
  return useStore(
    useMemo(() => {
      let previousThreadIds: readonly ThreadId[] = [];
      let previousResult: ThreadPlanCatalogEntry[] = [];
      let previousEntries = new Map<
        ThreadId,
        {
          shell: object | null;
          proposedPlanIds: readonly string[] | undefined;
          proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;
          entry: ThreadPlanCatalogEntry;
        }
      >();

      return (state) => {
        const sameThreadIds =
          previousThreadIds.length === threadIds.length &&
          previousThreadIds.every((id, index) => id === threadIds[index]);
        const nextEntries = new Map<
          ThreadId,
          {
            shell: object | null;
            proposedPlanIds: readonly string[] | undefined;
            proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;
            entry: ThreadPlanCatalogEntry;
          }
        >();
        const nextResult: ThreadPlanCatalogEntry[] = [];
        let changed = !sameThreadIds;

        for (const threadId of threadIds) {
          let shell: object | undefined;
          let proposedPlanIds: readonly string[] | undefined;
          let proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;

          for (const environmentState of [state.environmentStateById[environmentId]]) {
            if (!environmentState) continue;
            const matchedShell = environmentState.threadShellById[threadId];
            if (!matchedShell) {
              continue;
            }
            shell = matchedShell;
            proposedPlanIds = environmentState.proposedPlanIdsByThreadId[threadId];
            proposedPlansById = environmentState.proposedPlanByThreadId[threadId] as
              | Record<string, Thread["proposedPlans"][number]>
              | undefined;
            break;
          }

          if (!shell) {
            const previous = previousEntries.get(threadId);
            if (
              previous &&
              previous.shell === null &&
              previous.proposedPlanIds === undefined &&
              previous.proposedPlansById === undefined
            ) {
              nextEntries.set(threadId, previous);
              continue;
            }
            changed = true;
            nextEntries.set(threadId, {
              shell: null,
              proposedPlanIds: undefined,
              proposedPlansById: undefined,
              entry: { id: threadId, proposedPlans: EMPTY_PROPOSED_PLANS },
            });
            continue;
          }

          const previous = previousEntries.get(threadId);
          if (
            previous &&
            previous.shell === shell &&
            previous.proposedPlanIds === proposedPlanIds &&
            previous.proposedPlansById === proposedPlansById
          ) {
            nextEntries.set(threadId, previous);
            nextResult.push(previous.entry);
            continue;
          }

          changed = true;
          const proposedPlans =
            proposedPlanIds && proposedPlanIds.length > 0 && proposedPlansById
              ? proposedPlanIds.flatMap((planId) => {
                  const proposedPlan = proposedPlansById?.[planId];
                  return proposedPlan ? [proposedPlan] : [];
                })
              : EMPTY_PROPOSED_PLANS;
          const entry = { id: threadId, proposedPlans };
          nextEntries.set(threadId, {
            shell,
            proposedPlanIds,
            proposedPlansById,
            entry,
          });
          nextResult.push(entry);
        }

        if (!changed && previousResult.length === nextResult.length) {
          return previousResult;
        }

        previousThreadIds = threadIds;
        previousEntries = nextEntries;
        previousResult = nextResult;
        return nextResult;
      };
    }, [environmentId, threadIds]),
  );
}

function formatOutgoingPrompt(params: {
  provider: ProviderDriverKind;
  model: string | null;
  models: ReadonlyArray<ServerProvider["models"][number]>;
  effort: string | null;
  text: string;
}): string {
  const caps = getProviderModelCapabilities(params.models, params.model, params.provider);
  const promptEffort = resolvePromptInjectedEffort(caps, params.effort);
  return applyClaudePromptEffortPrefix(params.text, promptEffort);
}
type ChatViewProps = {
  readonly navigationSlot?: ((controls: ReactNode) => ReactNode) | undefined;
  /**
   * With a navigation slot, the header controls are normally compact because
   * the slot's tabs already name the chat. Desk sets this when its tab strip is
   * hidden, so the slot receives the full header with a visible chat title.
   */
  readonly navigationShowsTitle?: boolean | undefined;
} & (
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      routeKind: "draft";
      draftId: DraftId;
    }
);

function chatInteractionModeForServer(
  environmentId: EnvironmentId,
  provider: ProviderDriverKind,
): ProviderInteractionMode {
  if (provider !== "gemini") return DEFAULT_PROVIDER_INTERACTION_MODE;
  const descriptor = readWorkspaceEnvironmentDescriptor(environmentId);
  return descriptor?.capabilities.fullAccessChats === true
    ? DEFAULT_PROVIDER_INTERACTION_MODE
    : "gemini-bypass";
}

interface ComposerSendSnapshot {
  readonly astreaContentScope?: string | undefined;
  readonly axiomCommand?: import("@cafecode/contracts").AxiomCommand | undefined;
  readonly axiomWebEnabled?: boolean;
  readonly axiomMcpRevision?: number;
  readonly deliveryPriority?: import("@cafecode/contracts").ProviderDeliveryPriority;
  readonly subagentLimits?: SubagentLimits;
  readonly codexContextWindowOverride?: number | null;
  readonly codexPostTurnPercent?: number | null;
  promptText: string;
  images: ComposerImageAttachment[];
  files: import("@cafecode/contracts").ChatFileAttachment[];
  provider: ProviderDriverKind;
  model: string | null;
  providerModels: ReadonlyArray<ServerProvider["models"][number]>;
  promptEffort: string | null;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
}

type ServerEnqueueCommand = Extract<
  ClientOrchestrationCommand,
  { type: "thread.follow-up.enqueue" }
>;

/**
 * The transport has already retried this exact command through its reconnect
 * window. Only a new user gesture may consult it. Keep the original image bytes
 * and options in memory with the command, never in the persisted draft or the
 * automatic queue. The draft is only a compare-and-clear token for the editor.
 */
interface UnconfirmedEnqueue {
  readonly reservation: OutboxReservation;
  readonly command: ServerEnqueueCommand;
  readonly stagedSources?: readonly ComposerImageAttachment[];
  readonly draft: ComposerThreadDraftState | null;
}

/** A changed provider choice cannot inherit a previous command's authority. */
function sameEnqueuePolicy(command: ServerEnqueueCommand, snapshot: ComposerSendSnapshot) {
  return (
    command.runtimeMode === snapshot.runtimeMode &&
    command.interactionMode === snapshot.interactionMode &&
    command.deliveryPriority === snapshot.deliveryPriority &&
    command.axiomWebEnabled === snapshot.axiomWebEnabled &&
    command.axiomCommand?.name === snapshot.axiomCommand?.name &&
    command.axiomMcpRevision === snapshot.axiomMcpRevision &&
    JSON.stringify(command.modelSelection) === JSON.stringify(snapshot.modelSelection)
  );
}

/**
 * Compare editable content independently of background image-persistence
 * metadata. The draft store replaces the image and file arrays on every edit.
 * A fresh edit of the same queue item has its own volatile owner, including
 * after hydration, so old save acknowledgements cannot close its successor.
 */
function sameComposerContent(
  current: ComposerThreadDraftState | null,
  expected: ComposerThreadDraftState | null,
) {
  return (
    current?.nativeContentScope === expected?.nativeContentScope &&
    current?.prompt === expected?.prompt &&
    current?.images === expected?.images &&
    current?.files === expected?.files &&
    current?.queueEditingItemId === expected?.queueEditingItemId &&
    current?.queueEditingOwner === expected?.queueEditingOwner &&
    current?.axiomWebEnabled === expected?.axiomWebEnabled &&
    current?.axiomCommand?.name === expected?.axiomCommand?.name &&
    current?.axiomMcpRevision === expected?.axiomMcpRevision
  );
}

interface UnsentMessage {
  readonly reservation: OutboxReservation;
  readonly message: ChatMessage;
  readonly snapshot: ComposerSendSnapshot;
}

interface DirectMessageOutbox {
  readonly rows: readonly UnsentMessage[];
}

function disposeDirectMessageOutbox(outbox: DirectMessageOutbox) {
  for (const row of outbox.rows) revokeUserMessagePreviewUrls(row.message);
}

interface FollowUpQueueItem extends ComposerSendSnapshot {
  id: string;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  queuedAt: string;
  expanded: boolean;
  blockedReason: string | null;
  /** Volatile source-owned display provenance; persistence omits this token. */
  blockedFeedback?: object | undefined;
  dispatchState?: "pending" | "claimed";
  claimedDispatch?: { readonly commandId: CommandId; readonly messageId: MessageId };
  automaticSteerRetry?: {
    readonly nonSteerableTurnKind: CodexNonSteerableTurnKind | null;
    readonly sourceMessageId: MessageId;
    readonly legacyRootCompletionRetry?: LegacyRootCompletionRetry;
    /** Only an explicit retry may clear a settled dispatch failure. */
    readonly dispatchFailed?: true;
  } | null;
}

interface QueuedFollowUpPendingDispatch {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  messageId: MessageId;
  dispatchedAt: string;
}

type CodexNonSteerableTurnKind = "review" | "compact";

interface PendingSteerDispatch {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  /** Renderer attempt identity; never a new provider or retry authority. */
  readonly commandId: CommandId;
  readonly requiresIntentSequence: boolean;
  readonly turnId: TurnId | null;
  /** Display clock only. Do not substitute the latest turn after a handoff. */
  readonly turnStartedAt: string | null;
  /** Stop settlement requires the active Claude turn observed at admission. */
  readonly claudeActiveTurnId: TurnId | null;
  /** Exact native owner observed at the final steer admission boundary. */
  readonly providerInstanceId: string | null;
  readonly subagentRuntimeId: string | null;
  readonly snapshot: ComposerSendSnapshot;
  readonly dispatchedAt: string;
  readonly intentSequence: number | null;
  readonly deliveryStatus?: SteeringFollowUpViewItem["deliveryStatus"];
}

interface PendingSteerInterruptRecovery {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly interruptedTurnId: TurnId | null;
  readonly pendingMessageIds: readonly MessageId[];
  readonly requestedAt: string;
}

interface ManualStopBarrier {
  readonly threadId: ThreadId;
  readonly interruptedTurnId: TurnId | null;
  readonly requestedAt: string;
}

interface PendingMessageRevert {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly routeThreadKey: string;
  readonly draftTarget: ComposerThreadTarget;
  readonly messageId: MessageId;
  readonly turnCount: number;
  readonly promptText: string;
  readonly images: ComposerImageAttachment[];
  readonly files: ComposerFileAttachment[];
  readonly baselineActivityIds: ReadonlySet<string>;
}

/**
 * Capture reverted user attachments before dispatching `thread.checkpoint.revert`
 * because server projection prunes unreferenced message image files on revert.
 */
async function snapshotRevertedMessageAttachments(
  envId: EnvironmentId,
  targetThreadId: ThreadId,
  attachments: readonly ChatAttachment[] | undefined,
): Promise<{
  images: ComposerImageAttachment[];
  files: ComposerFileAttachment[];
}> {
  const files: ComposerFileAttachment[] = [];
  const images: ComposerImageAttachment[] = [];
  for (const attachment of attachments ?? []) {
    if (attachment.type === "file") {
      files.push(composerFileFromAttachment(envId, targetThreadId, attachment));
      continue;
    }
    if (attachment.type === "image" && attachment.previewUrl) {
      try {
        const response = await fetch(attachment.previewUrl, { credentials: "include" });
        if (!response.ok) continue;
        const blob = await response.blob();
        if (blob.size === 0) continue;
        const mimeType = blob.type || attachment.mimeType || "image/png";
        const file = new File([blob], attachment.name, { type: mimeType });
        const previewUrl = URL.createObjectURL(file);
        images.push({
          type: "image",
          id: randomUUID(),
          name: attachment.name,
          mimeType,
          sizeBytes: file.size || attachment.sizeBytes,
          previewUrl,
          file,
        });
      } catch {
        // Skip unreadable preview gracefully without blocking revert.
      }
    }
  }
  return { images, files };
}

function pendingSteerDispatchesForThread(
  current: Record<string, PendingSteerDispatch>,
  threadId: ThreadId,
): PendingSteerDispatch[] {
  return Object.values(current)
    .filter((pending) => pending.threadId === threadId)
    .toSorted((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt));
}

function threadHasProviderInterruptCompletedForRecovery(
  thread: Thread,
  recovery: PendingSteerInterruptRecovery,
): boolean {
  return thread.activities.some((activity) => {
    if (activity.kind !== "provider.turn.interrupt.completed") {
      return false;
    }
    if (activity.createdAt < recovery.requestedAt) {
      return false;
    }
    return recovery.interruptedTurnId === null || activity.turnId === recovery.interruptedTurnId;
  });
}

function threadHasProviderInterruptFailedForRecovery(
  thread: Thread,
  recovery: PendingSteerInterruptRecovery,
): boolean {
  return thread.activities.some((activity) => {
    if (activity.kind !== "provider.turn.interrupt.failed") {
      return false;
    }
    if (activity.createdAt < recovery.requestedAt) {
      return false;
    }
    return recovery.interruptedTurnId === null || activity.turnId === recovery.interruptedTurnId;
  });
}

function isAutomaticSteerRetryItem(item: FollowUpQueueItem): boolean {
  return item.automaticSteerRetry != null;
}

function resolveAutomaticSteerRetryBlocker(input: {
  readonly item: FollowUpQueueItem;
  readonly thread: Thread;
  readonly phase: SessionPhase;
}): "context-compaction-active" | "provider-steer-rejected" | "review-active-turn" | null {
  const retry = input.item.automaticSteerRetry ?? null;
  if (retry === null) {
    return null;
  }

  // A generic provider rejection is retryable only as the next turn. Retrying
  // it while the same turn is still active would immediately call the same
  // rejected extension again and could spin an unbounded steer/requeue loop.
  if (retry.nonSteerableTurnKind === null) {
    if (
      input.phase === "running" &&
      !threadHasActiveContextCompaction(input.thread, input.thread.session?.activeTurnId ?? null) &&
      canRetryLegacyCodexRootCompletion({
        thread: input.thread,
        retry: retry.legacyRootCompletionRetry,
      })
    ) {
      return null;
    }
    return input.phase === "running" ? "provider-steer-rejected" : null;
  }

  // Upstream Codex reports `activeTurnNotSteerable` for `/review` and
  // `/compact`. A compact-blocked steer should be retried only after the
  // compaction item finishes; a review-blocked steer must wait until the
  // current active turn is no longer running and can become the next turn.
  if (retry.nonSteerableTurnKind === "compact") {
    if (
      input.phase === "running" &&
      threadHasActiveContextCompaction(input.thread, input.thread.session?.activeTurnId ?? null)
    ) {
      return "context-compaction-active";
    }
    return null;
  }

  return input.phase === "running" ? "review-active-turn" : null;
}

function readSteerRecoveryMessageId(activity: OrchestrationThreadActivity): MessageId | null {
  const messageId =
    readRecoveredSteerMessageId({
      activityKind: activity.kind,
      payload: activity.payload,
    }) ??
    readDeliveredSteerMessageId({
      activityKind: activity.kind,
      payload: activity.payload,
    });
  return messageId === null ? null : MessageId.make(messageId);
}

function threadHasAssistantResponseAfterSteer(thread: Thread, pending: PendingSteerDispatch) {
  return thread.messages.some(
    (message) =>
      message.role === "assistant" &&
      message.createdAt > pending.dispatchedAt &&
      (pending.turnId === null || message.turnId === pending.turnId),
  );
}

function threadHasTerminalTurnAfterSteer(thread: Thread, pending: PendingSteerDispatch) {
  const latestTurn = thread.latestTurn;
  return (
    latestTurn !== null &&
    latestTurn.completedAt !== null &&
    latestTurn.completedAt > pending.dispatchedAt &&
    (pending.turnId === null || latestTurn.turnId === pending.turnId)
  );
}

function threadHasSteerFailureForPending(thread: Thread, pending: PendingSteerDispatch) {
  return thread.activities.some(
    (activity) =>
      doesSteerFailureActivityMatchPending({
        activity,
        pendingMessageId: pending.messageId,
        pendingIntentSequence: pending.intentSequence,
        requireExplicitIntent: pending.snapshot.provider === "muse",
        dispatchedAt: pending.dispatchedAt,
      }) &&
      doesSteerActivityMatchPendingAttempt({
        activity,
        pendingIntentSequence: pending.intentSequence,
        requiresIntentSequence: pending.requiresIntentSequence,
      }),
  );
}

function threadHasSteerRecoveryForMessage(thread: Thread, pending: PendingSteerDispatch) {
  return thread.activities.some(
    (activity) =>
      readSteerRecoveryMessageId(activity) === pending.messageId &&
      doesSteerActivityMatchPendingAttempt({
        activity,
        pendingIntentSequence: pending.intentSequence,
        requiresIntentSequence: pending.requiresIntentSequence,
      }),
  );
}

function threadHasSteerProcessingStarted(thread: Thread, pending: PendingSteerDispatch) {
  return thread.activities.some((activity) => {
    if (thread.session?.provider === "claudeAgent") {
      return doesClaudeSteerProcessingActivityMatchPending({
        activity,
        session: thread.session,
        pendingMessageId: pending.messageId,
        pendingIntentSequence: pending.intentSequence,
        requiresIntentSequence: pending.requiresIntentSequence,
        pendingTurnId: pending.turnId,
        pendingProviderInstanceId: pending.providerInstanceId,
        pendingSubagentRuntimeId: pending.subagentRuntimeId,
      });
    }
    if (activity.kind !== "task.progress") {
      return false;
    }

    const payload = readDebugRecord(activity.payload);
    const taskId = readDebugString(payload?.taskId);
    const description = readDebugString(payload?.description);
    const detail = readDebugString(payload?.detail);
    const isSteerProcessingActivity =
      taskId?.startsWith("codex-turn-steer-processing:") === true ||
      description === "Codex app-server began processing turn/steer." ||
      detail === "Codex app-server began processing turn/steer.";
    if (!isSteerProcessingActivity) {
      return false;
    }
    if (
      !doesSteerActivityMatchPendingAttempt({
        activity,
        pendingIntentSequence: pending.intentSequence,
        requiresIntentSequence: pending.requiresIntentSequence,
      })
    )
      return false;
    const processingMessageId = readSteerProcessingMessageId(payload);
    if (
      !isSteerProcessingActivityTimely({
        processingMessageId,
        activityCreatedAt: activity.createdAt,
        dispatchedAt: pending.dispatchedAt,
      })
    ) {
      return false;
    }
    // Codex can ACK a turn/start or steer against Cafe's provisional active
    // turn id, then report the concrete app-server active turn under a
    // different id. The backend repairs that projection, but the renderer may
    // still be holding an older pending-steer marker from before the repair.
    // Treat the explicit Codex steer-processing marker as enough to clear that
    // marker when it lands on the current provider-owned turn for the same
    // thread; unrelated task.progress rows still cannot clear it.
    const legacyTurnMatches =
      pending.turnId === null ||
      activity.turnId === pending.turnId ||
      (thread.session?.provider === "codex" &&
        activity.turnId !== null &&
        (activity.turnId === thread.session.activeTurnId ||
          activity.turnId === thread.latestTurn?.turnId));

    return doesSteerProcessingActivityMatchPending({
      pendingMessageId: pending.messageId,
      processingMessageId,
      legacyTurnMatches,
    });
  });
}

function threadHasConfirmedStopForPendingClaudeSteer(
  thread: Thread,
  pending: PendingSteerDispatch,
) {
  const { intentSequence, claudeActiveTurnId } = pending;
  if (claudeActiveTurnId === null || intentSequence === null) {
    return false;
  }

  // A successful Stop settles the shelf for the interrupted turn, even when
  // the next turn is already live. It gives no evidence of native consumption
  // and grants no authority to replay the message. The Stop intent, rather
  // than its later completion activity, must follow this exact steer attempt.
  return thread.activities.some((activity) => {
    if (
      activity.kind !== "provider.turn.interrupt.completed" ||
      activity.turnId !== claudeActiveTurnId
    ) {
      return false;
    }
    const payload = readDebugRecord(activity.payload);
    if (payload === null) return false;
    const stopSequence: unknown = Object.getOwnPropertyDescriptor(
      payload,
      "interruptIntentSequence",
    )?.value;
    return (
      typeof stopSequence === "number" &&
      Number.isSafeInteger(stopSequence) &&
      stopSequence > intentSequence
    );
  });
}

function threadHasResolvedPendingSteer(thread: Thread, pending: PendingSteerDispatch) {
  if (threadHasConfirmedStopForPendingClaudeSteer(thread, pending)) return true;
  // Muse reports one final result for each input. Only the dispatch's
  // captured owner can confirm it, even after a session replacement.
  const isMuse = pending.snapshot.provider === "muse";
  if (isMuse && readSettledSteerReceipt(thread, pending)) return true;
  // Submission or a terminal outcome can clear its own Gemini shelf row even
  // when the visible session has moved on. The message stays in the transcript.
  const isGemini = pending.snapshot.provider === "gemini";
  if (
    isGemini &&
    thread.activities.some((activity) =>
      doesGeminiSteerReceiptMatchPending({
        activity,
        pendingMessageId: pending.messageId,
        pendingTurnId: pending.turnId,
        pendingProviderInstanceId: pending.providerInstanceId,
        pendingSubagentRuntimeId: pending.subagentRuntimeId,
        pendingIntentSequence: pending.intentSequence,
        requiresIntentSequence: pending.requiresIntentSequence,
      }),
    )
  ) {
    return true;
  }
  return shouldResolvePendingSteerDispatch({
    provider: isGemini || isMuse ? pending.snapshot.provider : thread.session?.provider,
    terminalTurnAfterSteer: threadHasTerminalTurnAfterSteer(thread, pending),
    steerProcessingStarted: threadHasSteerProcessingStarted(thread, pending),
    steerFailureRecorded: threadHasSteerFailureForPending(thread, pending),
    steerRecoveryRecorded: threadHasSteerRecoveryForMessage(thread, pending),
    assistantResponseAfterSteer: threadHasAssistantResponseAfterSteer(thread, pending),
  });
}

function revokeQueuedFollowUpPreviewUrls(item: FollowUpQueueItem): void {
  for (const image of item.images) {
    revokeBlobPreviewUrl(image.previewUrl);
  }
}

function optimisticAttachmentsForSnapshot(snapshot: ComposerSendSnapshot) {
  return [
    ...snapshot.images.map((image) => ({
      type: "image" as const,
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      previewUrl: image.previewUrl,
    })),
    ...snapshot.files,
  ];
}

async function buildAttachmentsForSnapshot(
  snapshot: ComposerSendSnapshot,
  target: ScopedThreadRef,
): Promise<OrchestrationUploadChatAttachment[]> {
  return buildServerFollowUpEnqueueAttachments(snapshot.images, snapshot.files, {
    environmentId: target.environmentId,
    streamTarget: snapshot.provider === "axiom" || snapshot.astreaContentScope ? undefined : target,
  });
}

function useLocalDispatchState(input: {
  activeThread: Thread | undefined;
  activeLatestTurn: Thread["latestTurn"] | null;
  phase: SessionPhase;
  activePendingApproval: ApprovalRequestId | null;
  activePendingUserInput: ApprovalRequestId | null;
  threadError: string | null | undefined;
}) {
  const [localDispatch, setLocalDispatch] = useState<LocalDispatchSnapshot | null>(null);

  const beginLocalDispatch = useCallback(() => {
    setLocalDispatch((current) => current ?? createLocalDispatchSnapshot(input.activeThread));
  }, [input.activeThread]);

  const resetLocalDispatch = useCallback(() => {
    setLocalDispatch(null);
  }, []);

  const serverAcknowledgedLocalDispatch = useMemo(
    () =>
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: input.phase,
        latestTurn: input.activeLatestTurn,
        session: input.activeThread?.session ?? null,
        hasPendingApproval: input.activePendingApproval !== null,
        hasPendingUserInput: input.activePendingUserInput !== null,
        threadError: input.threadError,
      }),
    [
      input.activeLatestTurn,
      input.activePendingApproval,
      input.activePendingUserInput,
      input.activeThread?.session,
      input.phase,
      input.threadError,
      localDispatch,
    ],
  );

  useEffect(() => {
    if (!serverAcknowledgedLocalDispatch) {
      return;
    }
    resetLocalDispatch();
  }, [resetLocalDispatch, serverAcknowledgedLocalDispatch]);

  return {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt: localDispatch?.startedAt ?? null,
    isSendBusy: localDispatch !== null && !serverAcknowledgedLocalDispatch,
    serverAcknowledgedLocalDispatch,
  };
}

export default function ChatView(props: ChatViewProps) {
  const generation = useAstreaViewerGeneration(props.environmentId, props.threadId);
  return <ChatViewContent key={generation} {...props} />;
}

function ChatViewContent(props: ChatViewProps) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const { environmentId, threadId, routeKind } = props;
  const pane = useChatPane();
  const currentPaneRef = useRef(pane);
  currentPaneRef.current = pane;
  const { continueInNewChat } = useThreadActions();
  const onContinueInNewChat = useCallback(async () => {
    if (routeKind !== "server") return;
    await continueInNewChat(
      scopeThreadRef(environmentId, threadId),
      () => currentPaneRef.current.active && currentPaneRef.current.visible,
    );
  }, [continueInNewChat, environmentId, routeKind, threadId]);
  const sharedChatRuntime = useHasSharedChatRuntime();
  const { owns: ownsQueuedThread, revision: queueOwnershipRevision } = useChatPaneQueueOwnership(
    environmentId,
    threadId,
  );
  const runtimeKey = `chat-runtime:${environmentId}:`;
  const draftId = routeKind === "draft" ? props.draftId : null;
  const routeThreadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const routeThreadKey = useMemo(() => scopedThreadKey(routeThreadRef), [routeThreadRef]);
  const timelineViews = useChatPaneResource(
    "timeline-views",
    () => new Map<string, TimelineViewPosition>(),
  );
  const initialTimelinePosition = useMemo(
    () => timelineViews.get(routeThreadKey) ?? null,
    [timelineViews, routeThreadKey],
  );
  const composerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const serverThread = useStore(
    useMemo(
      () => createThreadSelectorByRef(routeKind === "server" ? routeThreadRef : null),
      [routeKind, routeThreadRef],
    ),
  );
  const serverThreadDetailHydrated = useStore((store) =>
    routeKind === "server" ? selectThreadDetailHydratedByRef(store, routeThreadRef) : true,
  );
  const liveWork = useStore((store) =>
    routeKind === "server"
      ? selectSidebarThreadSummaryByRef(store, routeThreadRef)?.liveWork
      : undefined,
  );
  const sessionRailFocusRef = useRef<HTMLDivElement>(null);
  const setStoreThreadError = useStore((store) => store.setError);
  const markThreadVisited = useUiStateStore((store) => store.markThreadVisited);
  const activeThreadLastVisitedAt = useUiStateStore((store) =>
    routeKind === "server" ? store.threadLastVisitedAtById[routeThreadKey] : undefined,
  );
  const persistedPlanSidebarOpen = useUiStateStore((store) =>
    routeKind === "server" ? store.threadPlanSidebarOpenById[routeThreadKey] : undefined,
  );
  const setPersistedPlanSidebarOpen = useUiStateStore((store) => store.setThreadPlanSidebarOpen);
  const globalSessionRailDocked = useUiStateStore((store) => store.sessionRailDocked);
  const setGlobalSessionRailDocked = useUiStateStore((store) => store.setSessionRailDocked);
  const sessionRailDocked = pane.sessionRailDocked ?? globalSessionRailDocked;
  const setSessionRailDocked = pane.onSessionRailDockedChange ?? setGlobalSessionRailDocked;
  const settings = useSettings();
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const timestampFormat = settings.timestampFormat;
  const autoOpenPlanSidebar = settings.autoOpenPlanSidebar;
  const navigate = useNavigate();
  const chatReferences = useMemo(
    () => ({
      environmentId,
      openChat: (targetId: ThreadId) => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, targetId)),
        });
      },
    }),
    [environmentId, navigate],
  );
  // Granular store selectors — avoid subscribing to prompt changes.
  const composerSubagentLimits = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.subagentLimits,
  );
  const composerContextOverride = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.codexContextWindowOverride,
  );
  const composerPostTurnPercent = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.codexPostTurnPercent,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const composerQuotaModels = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.modelSelectionByProvider,
  );
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const restoreComposerDraftContentIfEmpty = useComposerDraftStore(
    (store) => store.restoreComposerContentIfEmpty,
  );
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const promptRef = useRef("");
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const queueEditingItemId = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.queueEditingItemId,
  );
  // A Boolean selector changes only when eligibility changes, keeping ordinary
  // composer keystrokes off this large chat view's render path.
  const composerDraftEmpty = useComposerDraftStore((store) =>
    isClaudeContinuationDraftEmpty(store.getComposerDraft(composerDraftTarget)),
  );
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const activeComposerHandle = useComposerHandleContext();
  // Every pane owns its editor. Only the active pane publishes an alias for the
  // global palette; sharing the actual ref lets a sibling send the wrong draft.
  const composerRef = localComposerRef;
  useLayoutEffect(() => {
    if (!pane.active || !pane.visible || !activeComposerHandle) return;
    const handle = composerRef.current;
    activeComposerHandle.current = handle;
    return () => {
      if (activeComposerHandle.current === handle) activeComposerHandle.current = null;
    };
  });
  const [isTimelineScrolledAway, setIsTimelineScrolledAway] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [isCurrentMessageTopOffscreenAbove, setIsCurrentMessageTopOffscreenAbove] = useState(() =>
    Boolean(initialTimelinePosition?.currentMessageTopOffscreenAbove),
  );
  const [timelineAutoFollowTail, setTimelineAutoFollowTail] = useState(
    initialTimelinePosition?.following ?? true,
  );
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [selectedSubagent, setSelectedSubagent] = useState<SubagentDetailSelection | null>(null);
  const selectedSubagentTriggerRef = useRef<HTMLButtonElement | null>(null);
  const taskAtriumOpen = useTaskAtriumStore((state) => state.open);
  const [threadGoalDialog, setThreadGoalDialog] =
    useState<ThreadGoalDialogRequest>(CLOSED_THREAD_GOAL_DIALOG);
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<ChatMessage[]>([]);
  // Keep exact request identity across Settings as well as Desk navigation.
  const outboxScope = JSON.stringify([environmentId, threadId]);
  const [
    unconfirmedEnqueue,
    setUnconfirmedEnqueue,
    unconfirmedEnqueueRef,
    enqueueRegistry,
    enqueueOwner,
  ] = useComposerOutboxState<UnconfirmedEnqueue | null>(
    routeThreadRef,
    "queue",
    () => null,
    (entry) => entry === null,
  );
  const [stickTimelineToEndRevision, setStickTimelineToEndRevision] = useState(0);
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  optimisticUserMessagesRef.current = optimisticUserMessages;
  const [optimisticOwner, setOptimisticOwner] = useState(routeThreadKey);
  const optimisticOwnerRef = useRef(optimisticOwner);
  optimisticOwnerRef.current = optimisticOwner;
  const currentRouteThreadKeyRef = useRef(routeThreadKey);
  currentRouteThreadKeyRef.current = routeThreadKey;
  const chatViewMountedRef = useRef(false);
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, string | null>
  >({});
  const [stopReservations, setStopReservations] = useChatPaneSharedState<
    Readonly<Record<string, string>>
  >(`${runtimeKey}stop-reservations`, () => ({}));
  const [acceptedPreparationStops, setAcceptedPreparationStops, acceptedPreparationStopsRef] =
    useChatPaneSharedState<ReadonlyMap<string, PreparationStopOwner>>(
      `${runtimeKey}accepted-preparation-stops`,
      () => new Map(),
    );
  const stopInFlightThreads = useChatPaneResource(
    `${runtimeKey}stop-in-flight`,
    () => new Set<string>(),
  );
  const [isRevertingCheckpoint, setIsRevertingCheckpoint] = useState(false);
  const [pendingRevert, setPendingRevert] = useState<PendingMessageRevert | null>(null);
  const pendingRevertRef = useRef<PendingMessageRevert | null>(null);
  const revertConfirmationInFlightRef = useRef(false);
  const pendingRevertThread = useStore((state) =>
    pendingRevert
      ? selectThreadByRef(
          state,
          scopeThreadRef(pendingRevert.environmentId, pendingRevert.threadId),
        )
      : undefined,
  );
  useEffect(() => {
    return () => {
      const pending = pendingRevertRef.current;
      if (pending) {
        for (const image of pending.images) {
          revokeBlobPreviewUrl(image.previewUrl);
        }
        pendingRevertRef.current = null;
      }
    };
  }, []);
  const [respondingRequestIds, setRespondingRequestIds] = useState<ApprovalRequestId[]>([]);
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    ApprovalRequestId[]
  >([]);
  // State disables rendered controls; this synchronous reservation also covers
  // a second activation before React commits that disabled presentation.
  const userInputResponsesInFlightRef = useRef(new Set<string>());
  const userInputEditOwnerRef = useRef<object>({});
  const snoozedUserInputRequestIdsRef = useRef<Set<string>>(new Set());
  const [snoozedUserInputRequestIds, setSnoozedUserInputRequestIds] = useState<ApprovalRequestId[]>(
    [],
  );
  const [pendingUserInputAnswersByRequestId, setPendingUserInputAnswersByRequestId] = useState<
    Record<string, Record<string, PendingUserInputDraftAnswer>>
  >({});
  const pendingUserInputSecretDraftsRef = useRef(pendingUserInputAnswersByRequestId);
  pendingUserInputSecretDraftsRef.current = pendingUserInputAnswersByRequestId;
  const [pendingUserInputQuestionIndexByRequestId, setPendingUserInputQuestionIndexByRequestId] =
    useState<Record<string, number>>({});
  const [draftPlanSidebarOpenByThreadKey, setDraftPlanSidebarOpenByThreadKey] = useState<
    Record<string, boolean>
  >({});
  const viewportNeedsPlanSidebarSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const paneElementRef = useRef<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState<number | null>(null);
  const shouldUsePlanSidebarSheet =
    sharedChatRuntime && paneWidth !== null ? paneWidth <= 980 : viewportNeedsPlanSidebarSheet;
  const isMobile = useIsMobile();
  const isMacDesktopTitlebar = useMacDesktopTitlebar();
  const hasOnScreenKeyboard = useHasOnScreenKeyboard();
  const [mobileSessionSheetOpen, setMobileSessionSheetOpen] = useState(false);
  useEffect(() => {
    setMobileSessionSheetOpen(false);
  }, [routeThreadKey]);
  const draftPlanSidebarOpen =
    routeKind === "draft" ? draftPlanSidebarOpenByThreadKey[routeThreadKey] : undefined;
  const planSidebarOpenPreference =
    routeKind === "server" ? persistedPlanSidebarOpen : draftPlanSidebarOpen;
  const planSidebarOpen = planSidebarOpenPreference === true;
  const [attachmentPreviewHandoffByMessageId, setAttachmentPreviewHandoffByMessageId] = useState<
    Record<string, string[]>
  >({});
  const legendListRef = useRef<LegendListRef | null>(null);
  const cancelTimelineStickToEndRef = useRef<(() => void) | null>(null);
  const isAtEndRef = useRef(true);
  const isCurrentMessageTopOffscreenAboveRef = useRef(
    Boolean(initialTimelinePosition?.currentMessageTopOffscreenAbove),
  );
  const timelineUserScrollIntentSinceResetRef = useRef(false);
  const timelineUserScrollIntentSettleUntilMsRef = useRef(0);
  const timelineUserScrollIntentSettleTimeoutRef = useRef<number | null>(null);
  const timelineProgrammaticReviewUntilMsRef = useRef(0);
  const timelineProgrammaticReviewSettleTimeoutRef = useRef<number | null>(null);
  const timelineForcedScrollGenerationRef = useRef(0);
  const attachmentPreviewHandoffByMessageIdRef = useRef<Record<string, string[]>>({});
  const attachmentPreviewPromotionInFlightByMessageIdRef = useRef<Record<string, true>>({});
  const sendInFlightByThread = useChatPaneResource(
    `${runtimeKey}send-gates`,
    () => new Map<string, { current: boolean }>(),
  );
  const sendInFlightRef = useMemo(() => {
    const existing = sendInFlightByThread.get(threadId);
    if (existing) return existing;
    const gate = { current: false };
    sendInFlightByThread.set(threadId, gate);
    return gate;
  }, [sendInFlightByThread, threadId]);
  // The authenticated window owns failed previews. Switching Desk tabs may unmount
  // this component in the middle of an RPC, but cannot lose or replay input.
  // The immutable row and its original editable content travel together.
  const [outbox, setOutbox, outboxRef, directRegistry, directOwner] =
    useComposerOutboxState<DirectMessageOutbox>(
      routeThreadRef,
      "direct",
      () => ({ rows: [] }),
      (entry) => entry.rows.length === 0,
      disposeDirectMessageOutbox,
    );
  // A retried server row remains in history. Another view of this same chat
  // must keep the consumed marker instead of offering a second retry.
  const [resentMessageIds, setResentMessageIds, resentMessageIdsRef] = useChatPaneSharedState<
    ReadonlySet<MessageId>
  >(`resent-messages:${outboxScope}`, () => new Set());
  const queueDispatchInFlightRef = useChatPaneResource(`${runtimeKey}queue-io`, () => ({
    current: false,
  }));
  const [
    pendingSteerDispatchByMessageId,
    setPendingSteerDispatchByMessageId,
    pendingSteerDispatchByMessageIdRef,
  ] = useChatPaneSharedState<Record<string, PendingSteerDispatch>>(
    `${runtimeKey}steers`,
    () => ({}),
  );
  // Durable retryable-failure activities can outlive this component. Track
  // which source messages this mount has already reconstructed or explicitly
  // dismissed so snapshot refreshes remain idempotent, while a real reload can
  // rebuild unresolved entries from canonical thread state again.
  const handledRetryableSteerSourceMessageIdsRef = useChatPaneResource(
    `${runtimeKey}handled-retries`,
    () => ({ current: new Set<string>() }),
  );
  const legacyRootRecheckSourceMessageIdsRef = useChatPaneResource(
    `${runtimeKey}legacy-retries`,
    () => ({ current: new Set<string>() }),
  );
  const retryableSteerReconstructionInFlightRef = useChatPaneResource(
    `${runtimeKey}retry-io`,
    () => ({ current: new Set<string>() }),
  );
  const [
    pendingSteerInterruptRecoveryByThreadId,
    setPendingSteerInterruptRecoveryByThreadId,
    pendingSteerInterruptRecoveryByThreadIdRef,
  ] = useChatPaneSharedState<Record<string, PendingSteerInterruptRecovery>>(
    `${runtimeKey}recoveries`,
    () => ({}),
  );
  // The main Stop control is not the queue row's interrupt-and-submit action.
  // Keep recovered and ordinary queued input available, but prevent the queue
  // watchdog from converting a user cancellation into a fresh provider turn.
  const manualStopBarrierByThreadIdRef = useChatPaneResource(`${runtimeKey}stops`, () => ({
    current: {} as Record<string, ManualStopBarrier>,
  }));
  const manualStopGenerationByThreadIdRef = useChatPaneResource(
    `${runtimeKey}stop-generations`,
    () => ({
      current: {} as Record<string, number>,
    }),
  );
  const debugEnabled = useDesktopDebugEnabled();
  const desktopDebugEnabled = debugEnabled && pane.active && pane.visible;
  const [desktopDebugRevision, setDesktopDebugRevision] = useState(0);
  const lastDesktopDebugSnapshotPublishedAtMsRef = useRef(0);
  const desktopDebugSnapshotThrottleTimeoutRef = useRef<number | null>(null);
  const timelineScrollDebugSequenceRef = useRef(0);
  const timelineScrollDebugEventsRef = useRef<TimelineScrollDebugEvent[]>([]);
  const followUpQueueDebugRef = useRef({
    watchdogIntervalMs: FOLLOW_UP_QUEUE_WATCHDOG_INTERVAL_MS,
    watchdogTickCount: 0,
    lastTickAt: null as string | null,
    lastAttemptAt: null as string | null,
    lastAttemptSource: null as string | null,
    lastAttemptResult: null as string | null,
    lastAttemptThreadId: null as string | null,
    lastAttemptItemId: null as string | null,
  });
  const [dispatchGateRevision, setDispatchGateRevision] = useState(0);
  const setSendInFlight = useCallback(
    (next: boolean) => {
      if (sendInFlightRef.current === next) return;
      sendInFlightRef.current = next;
      setDispatchGateRevision((revision) => revision + 1);
    },
    [sendInFlightRef],
  );
  const setQueueDispatchInFlight = useCallback(
    (next: boolean) => {
      if (queueDispatchInFlightRef.current === next) return;
      queueDispatchInFlightRef.current = next;
      setDispatchGateRevision((revision) => revision + 1);
    },
    [queueDispatchInFlightRef],
  );
  useEffect(() => {
    chatViewMountedRef.current = true;
    return () => {
      chatViewMountedRef.current = false;
    };
  }, []);
  const updatePendingSteerDispatches = useCallback(
    (
      updater: (
        current: Record<string, PendingSteerDispatch>,
      ) => Record<string, PendingSteerDispatch>,
    ) => {
      const current = pendingSteerDispatchByMessageIdRef.current;
      const next = updater(current);
      if (next === current) {
        return;
      }
      pendingSteerDispatchByMessageIdRef.current = next;
      setPendingSteerDispatchByMessageId(next);
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [desktopDebugEnabled, pendingSteerDispatchByMessageIdRef, setPendingSteerDispatchByMessageId],
  );
  const removePendingSteerDispatch = useCallback(
    (messageId: MessageId) => {
      updatePendingSteerDispatches((current) => {
        if (!(String(messageId) in current)) {
          return current;
        }
        const next = { ...current };
        delete next[String(messageId)];
        return next;
      });
    },
    [updatePendingSteerDispatches],
  );
  const updatePendingSteerInterruptRecoveries = useCallback(
    (
      updater: (
        current: Record<string, PendingSteerInterruptRecovery>,
      ) => Record<string, PendingSteerInterruptRecovery>,
    ) => {
      const current = pendingSteerInterruptRecoveryByThreadIdRef.current;
      const next = updater(current);
      if (next === current) {
        return;
      }
      pendingSteerInterruptRecoveryByThreadIdRef.current = next;
      setPendingSteerInterruptRecoveryByThreadId(next);
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [
      desktopDebugEnabled,
      pendingSteerInterruptRecoveryByThreadIdRef,
      setPendingSteerInterruptRecoveryByThreadId,
    ],
  );
  const updateManualStopBarrier = useCallback(
    (threadId: ThreadId, barrier: ManualStopBarrier | null) => {
      const current = manualStopBarrierByThreadIdRef.current;
      if (barrier === null) {
        if (!(threadId in current)) {
          return;
        }
        const next = { ...current };
        delete next[threadId];
        manualStopBarrierByThreadIdRef.current = next;
      } else {
        manualStopBarrierByThreadIdRef.current = {
          ...current,
          [threadId]: barrier,
        };
      }
      // A later explicit resume may remove the barrier, but must not revive
      // pre-Stop asynchronous preparation from an older send attempt.
      manualStopGenerationByThreadIdRef.current[threadId] =
        (manualStopGenerationByThreadIdRef.current[threadId] ?? 0) + 1;
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [desktopDebugEnabled, manualStopBarrierByThreadIdRef, manualStopGenerationByThreadIdRef],
  );
  useEffect(() => {
    if (!desktopDebugEnabled) {
      return;
    }

    const intervalId = window.setInterval(() => {
      setDesktopDebugRevision((revision) => revision + 1);
    }, DEBUG_RENDERER_HEARTBEAT_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [desktopDebugEnabled]);
  useEffect(
    () => () => {
      if (desktopDebugSnapshotThrottleTimeoutRef.current !== null) {
        window.clearTimeout(desktopDebugSnapshotThrottleTimeoutRef.current);
        desktopDebugSnapshotThrottleTimeoutRef.current = null;
      }
    },
    [],
  );
  const dispatchFollowUpTurnStartRef = useRef<
    ((item: FollowUpQueueItem, options?: { independentAnswer?: boolean }) => Promise<void>) | null
  >(null);
  const dispatchQueuedSteerRetryRef = useRef<((item: FollowUpQueueItem) => Promise<void>) | null>(
    null,
  );
  const queuePersistence = useChatPaneResource(
    `${runtimeKey}persistence`,
    createFollowUpQueuePersistence,
  );
  const initialQueueLoadErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (initialQueueLoadErrorRef.current)
      toastManager.add({
        type: "error",
        title: uiText("Queue could not be restored", undefined, undefined, uiLocale),
        description: initialQueueLoadErrorRef.current,
      });
  }, []);
  const [followUpQueueByThreadId, setFollowUpQueueState, followUpQueueByThreadIdRef] =
    useChatPaneSharedState<Record<string, FollowUpQueueItem[]>>(
      `${runtimeKey}queues`,
      () => {
        const loaded = queuePersistence.load(environmentId);
        if (!loaded.ok) {
          initialQueueLoadErrorRef.current = loaded.error;
          return {};
        }
        const result: Record<string, FollowUpQueueItem[]> = {};
        for (const item of [...loaded.value.pending, ...loaded.value.claimed])
          (result[item.threadId] ??= []).push(item);
        return result;
      },
      (queues) => {
        // Shared queue previews belong to the layout runtime, not whichever tab
        // happens to be selected. Closing a pane must not revoke another pane's image.
        for (const items of Object.values(queues)) {
          for (const item of items) revokeQueuedFollowUpPreviewUrls(item);
        }
      },
    );
  const queuePersistenceTailRef = useChatPaneResource(`${runtimeKey}persistence-tail`, () => ({
    current: Promise.resolve() as Promise<unknown>,
  }));
  const persistFollowUpQueues = useCallback(
    (targetEnvironmentId: EnvironmentId, queues: Record<string, FollowUpQueueItem[]>) => {
      const entries = Object.values(queues)
        .flat()
        .filter((item) => item.environmentId === targetEnvironmentId);
      const operation = queuePersistenceTailRef.current.then(() =>
        queuePersistence.save(targetEnvironmentId, entries),
      );
      queuePersistenceTailRef.current = operation;
      return operation;
    },
    [queuePersistence, queuePersistenceTailRef],
  );
  const setFollowUpQueueByThreadId = useCallback(
    (
      update: (current: Record<string, FollowUpQueueItem[]>) => Record<string, FollowUpQueueItem[]>,
    ) => {
      const next = update(followUpQueueByThreadIdRef.current);
      // Dispatch and edit admission read this ref synchronously, not React's
      // next paint. A row cannot be claimed twice in the same event window.
      followUpQueueByThreadIdRef.current = next;
      setFollowUpQueueState(next);
    },
    [followUpQueueByThreadIdRef, setFollowUpQueueState],
  );
  const loadedQueueEnvironmentsRef = useChatPaneResource(`${runtimeKey}loaded`, () => ({
    current: new Set([environmentId]),
  }));
  useEffect(() => {
    if (loadedQueueEnvironmentsRef.current.has(environmentId)) return;
    loadedQueueEnvironmentsRef.current.add(environmentId);
    const loaded = queuePersistence.load(environmentId);
    if (!loaded.ok) {
      toastManager.add({
        type: "error",
        title: uiText("Queue could not be restored", undefined, undefined, uiLocale),
        description: loaded.error,
      });
      return;
    }
    setFollowUpQueueByThreadId((existing) => {
      const next = { ...existing };
      for (const item of [...loaded.value.pending, ...loaded.value.claimed])
        next[item.threadId] = [
          ...(next[item.threadId] ?? []).filter((entry) => entry.id !== item.id),
          item,
        ];
      return next;
    });
  }, [environmentId, queuePersistence, setFollowUpQueueByThreadId, loadedQueueEnvironmentsRef]);
  const [
    queuedFollowUpPendingDispatchByThreadId,
    setQueuedFollowUpPendingDispatchByThreadId,
    queuedFollowUpPendingDispatchByThreadIdRef,
  ] = useChatPaneSharedState<Record<string, QueuedFollowUpPendingDispatch>>(
    `${runtimeKey}pending-queue`,
    () => ({}),
  );
  const desktopDebugEnabledRef = useRef(desktopDebugEnabled);
  desktopDebugEnabledRef.current = desktopDebugEnabled;

  const fallbackDraftProjectRef = draftThread?.projectId
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useStore(
    useMemo(() => createProjectSelectorByRef(fallbackDraftProjectRef), [fallbackDraftProjectRef]),
  );
  const localDraftError =
    routeKind === "server" && serverThread
      ? null
      : ((draftId ? localDraftErrorsByDraftId[draftId] : null) ?? null);
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread(
            threadId,
            draftThread,
            fallbackDraftProject?.defaultModelSelection ?? {
              instanceId: ProviderInstanceId.make("codex"),
              model: DEFAULT_MODEL,
            },
            localDraftError,
          )
        : undefined,
    [draftThread, fallbackDraftProject?.defaultModelSelection, localDraftError, threadId],
  );
  const isServerThread = routeKind === "server" && serverThread !== undefined;
  const activeThread = isServerThread ? serverThread : localDraftThread;
  const activeStopKey = activeThread
    ? scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id))
    : null;
  const pendingStopRequest =
    activeStopKey !== null && stopReservations[activeStopKey] !== undefined;
  const runtimeMode = DEFAULT_RUNTIME_MODE;
  const interactionMode = DEFAULT_PROVIDER_INTERACTION_MODE;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  // Avoid subscribing ChatView to the full workspace project/thread catalogs so
  // unrelated background chats streaming or updating activities do not re-render
  // the active ChatView. Subscribe only to thread ID membership and to the
  // specific threads currently holding queued follow-ups or pending steers.
  const workspaceThreadIds = useStore((state) =>
    environmentId
      ? (state.environmentStateById[environmentId]?.threadIds ?? EMPTY_WORKSPACE_THREAD_IDS)
      : EMPTY_WORKSPACE_THREAD_IDS,
  );
  const watchedQueueAndSteerThreadRefs = useMemo(() => {
    const seen = new Set<string>();
    const refs: Array<ScopedThreadRef> = [];
    const addRef = (targetEnvironmentId: EnvironmentId | null | undefined, tid: string) => {
      if (!targetEnvironmentId || !tid) return;
      const threadRef = scopeThreadRef(targetEnvironmentId, tid as ThreadId);
      const key = scopedThreadKey(threadRef);
      if (seen.has(key)) return;
      seen.add(key);
      refs.push(threadRef);
    };
    for (const recovery of Object.values(pendingSteerInterruptRecoveryByThreadId)) {
      addRef(recovery.environmentId, recovery.threadId);
    }
    for (const pending of Object.values(pendingSteerDispatchByMessageId)) {
      addRef(pending.environmentId, pending.threadId);
    }
    for (const pending of Object.values(queuedFollowUpPendingDispatchByThreadId)) {
      addRef(pending.environmentId, pending.threadId);
    }
    for (const [queuedThreadId, items] of Object.entries(followUpQueueByThreadId)) {
      for (const item of items) {
        addRef(item.environmentId ?? environmentId, queuedThreadId);
      }
    }
    return refs;
  }, [
    environmentId,
    followUpQueueByThreadId,
    pendingSteerDispatchByMessageId,
    pendingSteerInterruptRecoveryByThreadId,
    queuedFollowUpPendingDispatchByThreadId,
  ]);
  const watchedQueueAndSteerThreads = useStore(
    useShallow((state) =>
      watchedQueueAndSteerThreadRefs.length === 0
        ? EMPTY_WATCHED_THREADS
        : watchedQueueAndSteerThreadRefs.map((ref) => selectThreadByRef(state, ref)),
    ),
  );
  const activeThreadId = activeThread?.id ?? null;
  const { byMessage: steerReceipts, update: updateSteerReceipt } = useSteerReceipts(
    runtimeKey,
    activeThreadId,
    activeThread?.activities ?? EMPTY_ACTIVITIES,
  );
  const recordFollowUpQueueDebugAttempt = useCallback(
    (
      source: string,
      result: string,
      details: { readonly threadId?: ThreadId | null; readonly itemId?: string | null } = {},
    ) => {
      const now = new Date().toISOString();
      followUpQueueDebugRef.current = {
        ...followUpQueueDebugRef.current,
        watchdogTickCount:
          source === "watchdog"
            ? followUpQueueDebugRef.current.watchdogTickCount + 1
            : followUpQueueDebugRef.current.watchdogTickCount,
        lastTickAt: source === "watchdog" ? now : followUpQueueDebugRef.current.lastTickAt,
        lastAttemptAt: now,
        lastAttemptSource: source,
        lastAttemptResult: result,
        lastAttemptThreadId: details.threadId ?? activeThreadId,
        lastAttemptItemId: details.itemId ?? null,
      };
      if (desktopDebugEnabled) {
        setDesktopDebugRevision((revision) => revision + 1);
      }
    },
    [activeThreadId, desktopDebugEnabled],
  );
  const knownThreadIds = useMemo(() => new Set<string>(workspaceThreadIds), [workspaceThreadIds]);
  const previousActiveThreadIdRef = useRef<ThreadId | null>(null);
  useEffect(() => {
    // The old single-route migration guessed that one orphan queue belonged to
    // the newly opened chat. In a Desk that can silently retarget another tab's
    // input. Draft promotion retains its explicit thread identity; unknown rows
    // stay attached to their original identity instead of guessing a recipient.
    if (sharedChatRuntime) return;
    if (!activeThreadId) {
      return;
    }

    const previousActiveThreadId = previousActiveThreadIdRef.current;
    if (previousActiveThreadId !== activeThreadId) {
      previousActiveThreadIdRef.current = activeThreadId;
    }

    setFollowUpQueueByThreadId((existing) =>
      rekeyQueuedFollowUpsForActiveThread({
        queuesByThreadId: existing,
        activeThreadId,
        previousActiveThreadId,
        knownThreadIds,
      }),
    );
  }, [activeThreadId, knownThreadIds, setFollowUpQueueByThreadId, sharedChatRuntime]);
  const setQueuedFollowUpPendingDispatch = useCallback(
    (pending: QueuedFollowUpPendingDispatch | null, targetThreadId: ThreadId) => {
      const current = queuedFollowUpPendingDispatchByThreadIdRef.current;
      if (pending === null) {
        if (!(targetThreadId in current)) return;
        const next = { ...current };
        delete next[targetThreadId];
        queuedFollowUpPendingDispatchByThreadIdRef.current = next;
        setQueuedFollowUpPendingDispatchByThreadId(next);
        return;
      }

      const existing = current[targetThreadId];
      if (
        existing?.environmentId === pending.environmentId &&
        existing.threadId === pending.threadId &&
        existing.messageId === pending.messageId &&
        existing.dispatchedAt === pending.dispatchedAt
      ) {
        return;
      }
      queuedFollowUpPendingDispatchByThreadIdRef.current = {
        ...current,
        [targetThreadId]: pending,
      };
      setQueuedFollowUpPendingDispatchByThreadId(
        queuedFollowUpPendingDispatchByThreadIdRef.current,
      );
    },
    [queuedFollowUpPendingDispatchByThreadIdRef, setQueuedFollowUpPendingDispatchByThreadId],
  );
  const activeLatestTurn = activeThread?.latestTurn ?? null;
  const resendInFlightRef = useRef<{ threadKey: string; messageId: MessageId } | null>(null);
  const [resendingMessageId, setResendingMessageId] = useState<MessageId | null>(null);
  const recordTimelineScrollDebugEvent = useCallback((input: TimelineScrollDebugEventInput) => {
    if (!desktopDebugEnabledRef.current) {
      return;
    }

    const event: TimelineScrollDebugEvent = {
      ...input,
      sequence: timelineScrollDebugSequenceRef.current + 1,
      capturedAt: new Date().toISOString(),
    };
    timelineScrollDebugSequenceRef.current = event.sequence;
    timelineScrollDebugEventsRef.current = [
      ...timelineScrollDebugEventsRef.current.slice(1 - DEBUG_TIMELINE_SCROLL_EVENT_LIMIT),
      event,
    ];
    setDesktopDebugRevision((revision) => revision + 1);
  }, []);
  const recordChatViewTimelineScrollDebugEvent = useCallback(
    (reason: string, details?: Record<string, unknown>) => {
      recordTimelineScrollDebugEvent({
        source: "ChatView",
        reason,
        activeThreadId,
        activeTurnId: activeLatestTurn?.turnId ?? null,
        ...(details ? { details } : {}),
      });
    },
    [activeLatestTurn?.turnId, activeThreadId, recordTimelineScrollDebugEvent],
  );
  useEffect(() => {
    if (!activeThread) {
      return;
    }

    const queuedSourceMessageIds = new Set<string>(
      Object.values(followUpQueueByThreadIdRef.current)
        .flat()
        .flatMap((item) =>
          item.automaticSteerRetry === null || item.automaticSteerRetry === undefined
            ? []
            : [String(item.automaticSteerRetry.sourceMessageId)],
        ),
    );
    const candidates = deriveRetryableSteerReplayCandidates({
      thread: activeThread,
      existingSourceMessageIds: queuedSourceMessageIds,
    });

    for (const candidate of candidates) {
      const sourceMessageKey = String(candidate.failure.messageId);
      // A legacy root-idle recheck can be declined by the corrected server.
      // Restore that distinct, non-retrying result once so the saved message
      // remains visible. Keep the ordinary per-message deduplication: changing
      // it for every failure generation could reopen rejected compact loops.
      const restoreBlockedRootRecheck =
        legacyRootRecheckSourceMessageIdsRef.current.has(sourceMessageKey) &&
        candidate.failure.rootIdleRecheckBlocked === true;
      if (
        handledRetryableSteerSourceMessageIdsRef.current.has(sourceMessageKey) &&
        !restoreBlockedRootRecheck
      )
        continue;
      if (retryableSteerReconstructionInFlightRef.current.has(sourceMessageKey)) {
        continue;
      }
      const pending = pendingSteerDispatchByMessageIdRef.current[sourceMessageKey];
      if (
        pending &&
        !doesRetryableSteerFailureMatchPendingAttempt({
          failureIntentSequence: candidate.failure.intentSequence,
          pendingIntentSequence: pending.intentSequence,
          requiresIntentSequence: pending.requiresIntentSequence,
        })
      ) {
        // The legacy blocked-root exception above permits restoring the exact
        // rejected generation once, never replacing a newer in-flight retry.
        // Before its command ACK, keep ownership with the reused pending row.
        continue;
      }
      retryableSteerReconstructionInFlightRef.current.add(sourceMessageKey);
      if (pending) {
        removePendingSteerDispatch(candidate.failure.messageId);
      }
      setOptimisticUserMessages((existing) => {
        const removed = existing.filter((message) => message.id === candidate.failure.messageId);
        // A live pending snapshot transfers ownership of its blob previews to
        // the retry shelf. Reload reconstruction has no such renderer-owned
        // File, so any stale optimistic previews can be released normally.
        if (!pending) {
          for (const message of removed) {
            revokeUserMessagePreviewUrls(message);
          }
        }
        return existing.filter((message) => message.id !== candidate.failure.messageId);
      });

      void (async () => {
        try {
          const restored = pending
            ? {
                images: pending.snapshot.images,
                files: pending.snapshot.files,
                unavailableCount: 0,
              }
            : await restoreCanonicalRetryImages(candidate.message.attachments);
          const snapshot: ComposerSendSnapshot = pending?.snapshot ?? {
            // Older image-only messages contain Cafe's transport bootstrap
            // text. Restore the original empty composer text when images are
            // still present so retries do not expose or duplicate that marker.
            promptText:
              candidate.message.text === LEGACY_IMAGE_ONLY_BOOTSTRAP_PROMPT &&
              (candidate.message.attachments?.length ?? 0) > 0
                ? ""
                : candidate.message.text,
            images: restored.images,
            files: restored.files,
            provider: activeThread.session?.provider ?? ProviderDriverKind.make("codex"),
            model: activeThread.modelSelection.model,
            // Canonical message text is already provider-formatted. Keeping
            // capabilities empty avoids injecting a second Claude effort
            // prefix when reconstructing historical provider input.
            providerModels: [],
            promptEffort: null,
            modelSelection: activeThread.modelSelection,
            runtimeMode: activeThread.runtimeMode,
            interactionMode: activeThread.interactionMode,
            ...(activeThread.session?.provider === "axiom" &&
            candidate.failure.axiomWebConsent?.instanceId === activeThread.modelSelection.instanceId
              ? { axiomWebEnabled: candidate.failure.axiomWebConsent.enabled }
              : {}),
            ...(activeThread.session?.provider === "axiom" &&
            candidate.failure.axiomCommandSelection?.instanceId ===
              activeThread.modelSelection.instanceId
              ? { axiomCommand: candidate.failure.axiomCommandSelection.command }
              : {}),
            ...(activeThread.session?.provider === "axiom" &&
            candidate.failure.axiomMcpSelection?.instanceId ===
              activeThread.modelSelection.instanceId
              ? { axiomMcpRevision: candidate.failure.axiomMcpSelection.revision }
              : {}),
          };
          const queuedItem: FollowUpQueueItem = {
            ...snapshot,
            id: newMessageId(),
            environmentId: pending?.environmentId ?? activeThread.environmentId,
            threadId: pending?.threadId ?? activeThread.id,
            queuedAt: candidate.failedAt,
            expanded: false,
            ...(restored.unavailableCount > 0
              ? createQueuedFollowUpFeedback({
                  code: "missing-attachments",
                  count: restored.unavailableCount,
                })
              : { blockedReason: null }),
            automaticSteerRetry: {
              nonSteerableTurnKind: candidate.failure.turnKind,
              sourceMessageId: candidate.failure.messageId,
              ...(candidate.failure.legacyRootCompletionRetry
                ? { legacyRootCompletionRetry: candidate.failure.legacyRootCompletionRetry }
                : {}),
            },
          };

          handledRetryableSteerSourceMessageIdsRef.current.add(sourceMessageKey);
          if (candidate.failure.legacyRootCompletionRetry) {
            legacyRootRecheckSourceMessageIdsRef.current.add(sourceMessageKey);
          } else {
            legacyRootRecheckSourceMessageIdsRef.current.delete(sourceMessageKey);
          }
          setFollowUpQueueByThreadId((existing) => {
            const current = existing[queuedItem.threadId] ?? EMPTY_FOLLOW_UP_QUEUE;
            if (
              current.some(
                (item) => item.automaticSteerRetry?.sourceMessageId === candidate.failure.messageId,
              )
            ) {
              return existing;
            }
            return {
              ...existing,
              [queuedItem.threadId]: [...current, queuedItem],
            };
          });
        } finally {
          retryableSteerReconstructionInFlightRef.current.delete(sourceMessageKey);
        }
      })();
    }
  }, [
    activeThread,
    removePendingSteerDispatch,
    setFollowUpQueueByThreadId,
    followUpQueueByThreadIdRef,
    pendingSteerDispatchByMessageIdRef,
    handledRetryableSteerSourceMessageIdsRef,
    retryableSteerReconstructionInFlightRef,
    legacyRootRecheckSourceMessageIdsRef,
  ]);
  useEffect(() => {
    const recoveries = Object.values(pendingSteerInterruptRecoveryByThreadId);
    if (recoveries.length === 0) {
      return;
    }

    const storeState = useStore.getState();

    for (const recovery of recoveries) {
      if (!ownsQueuedThread(recovery.environmentId, recovery.threadId)) continue;
      const thread = selectThreadByRef(
        storeState,
        scopeThreadRef(recovery.environmentId, recovery.threadId),
      );
      if (thread === undefined) {
        continue;
      }

      if (threadHasProviderInterruptFailedForRecovery(thread, recovery)) {
        recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "provider-interrupt-failed", {
          threadId: recovery.threadId,
        });
        updatePendingSteerInterruptRecoveries((current) => {
          if (!(recovery.threadId in current)) {
            return current;
          }
          const next = { ...current };
          delete next[recovery.threadId];
          return next;
        });
        continue;
      }

      if (!threadHasProviderInterruptCompletedForRecovery(thread, recovery)) {
        continue;
      }

      const pendingSteers = recovery.pendingMessageIds
        .map((messageId) => pendingSteerDispatchByMessageIdRef.current[String(messageId)])
        .filter((pending): pending is PendingSteerDispatch => pending !== undefined);
      const merged = mergePendingSteerSnapshotsForInterruptedTurn(
        pendingSteers.map((pending) => pending.snapshot),
      );

      updatePendingSteerInterruptRecoveries((current) => {
        if (!(recovery.threadId in current)) {
          return current;
        }
        const next = { ...current };
        delete next[recovery.threadId];
        return next;
      });

      if (
        merged === null ||
        (merged.promptText.length === 0 && merged.images.length === 0 && merged.files.length === 0)
      ) {
        recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "no-pending-steers-to-replay", {
          threadId: recovery.threadId,
        });
        continue;
      }

      updatePendingSteerDispatches((current) => {
        let next: Record<string, PendingSteerDispatch> | null = null;
        for (const messageId of recovery.pendingMessageIds) {
          if (!(String(messageId) in current)) {
            continue;
          }
          next ??= { ...current };
          delete next[String(messageId)];
        }
        return next ?? current;
      });
      setOptimisticUserMessages((existing) => {
        const pendingIds = new Set(recovery.pendingMessageIds.map(String));
        const removed = existing.filter((message) => pendingIds.has(String(message.id)));
        for (const message of removed) {
          revokeUserMessagePreviewUrls(message);
        }
        return existing.filter((message) => !pendingIds.has(String(message.id)));
      });

      const firstPendingSteer = pendingSteers[0];
      if (firstPendingSteer === undefined) {
        recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "pending-steers-already-clear", {
          threadId: recovery.threadId,
        });
        continue;
      }

      const queuedItem: FollowUpQueueItem = {
        ...firstPendingSteer.snapshot,
        promptText: merged.promptText,
        images: merged.images,
        files: merged.files,
        id: newMessageId(),
        environmentId: recovery.environmentId,
        threadId: recovery.threadId,
        queuedAt: new Date().toISOString(),
        expanded: false,
        blockedReason: null,
      };

      // This mirrors upstream Codex TUI's Esc path: once the interrupted turn
      // reaches the UI, drain all pending steers and submit the merged steer
      // before ordinary queued follow-ups. The provider has already cleared its
      // pending input by this point, so the replay cannot duplicate an ACKed
      // steer still waiting inside Codex.
      setFollowUpQueueByThreadId((existing) => ({
        ...existing,
        [recovery.threadId]: [
          queuedItem,
          ...(existing[recovery.threadId] ?? EMPTY_FOLLOW_UP_QUEUE),
        ],
      }));
      recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "requeued-merged-steers", {
        threadId: recovery.threadId,
        itemId: queuedItem.id,
      });
    }
  }, [
    watchedQueueAndSteerThreads,
    pendingSteerInterruptRecoveryByThreadId,
    recordFollowUpQueueDebugAttempt,
    setFollowUpQueueByThreadId,
    updatePendingSteerDispatches,
    updatePendingSteerInterruptRecoveries,
    ownsQueuedThread,
    queueOwnershipRevision,
    pendingSteerDispatchByMessageIdRef,
  ]);
  useEffect(() => {
    if (Object.keys(pendingSteerDispatchByMessageId).length === 0) {
      return;
    }

    const storeState = useStore.getState();
    updatePendingSteerDispatches((current) => {
      let next: Record<string, PendingSteerDispatch> | null = null;
      for (const [messageId, pending] of Object.entries(current)) {
        const thread = selectThreadByRef(
          storeState,
          scopeThreadRef(pending.environmentId, pending.threadId),
        );
        const interruptRecovery =
          pendingSteerInterruptRecoveryByThreadIdRef.current[pending.threadId];
        if (
          interruptRecovery?.pendingMessageIds.some((pendingMessageId) => {
            return String(pendingMessageId) === messageId;
          }) === true
        ) {
          continue;
        }
        if (thread === undefined || thread.environmentId !== pending.environmentId) {
          continue;
        }
        if (!threadHasResolvedPendingSteer(thread, pending)) {
          const deliveryStatus = deriveSteeringDeliveryStatus({
            provider: pending.snapshot.provider === "muse" ? "muse" : thread.session?.provider,
            activities: thread.activities,
            pendingMessageId: pending.messageId,
            pendingIntentSequence: pending.intentSequence,
            dispatchedAt: pending.dispatchedAt,
            previousStatus: pending.deliveryStatus,
            requiresIntentSequence: pending.requiresIntentSequence,
          });
          // Detail snapshots retain a bounded activity tail. Remember observed
          // receipt/wait phases so trimming or catch-up cannot flash "Sending".
          if (
            (deliveryStatus === "received" || deliveryStatus === "waiting") &&
            deliveryStatus !== pending.deliveryStatus
          ) {
            next ??= { ...current };
            next[messageId] = { ...pending, deliveryStatus };
          }
          continue;
        }
        // Evaluate receipts only after the delivery owner has independently
        // settled this attempt. A Stop or generic completion alone produces
        // no positive evidence and cannot mark a sibling message as consumed.
        const receipt = readSettledSteerReceipt(thread, pending);
        if (receipt) updateSteerReceipt(thread.id, pending.messageId, receipt);
        next ??= { ...current };
        delete next[messageId];
      }
      return next ?? current;
    });
  }, [
    updateSteerReceipt,
    watchedQueueAndSteerThreads,
    pendingSteerDispatchByMessageId,
    pendingSteerInterruptRecoveryByThreadId,
    updatePendingSteerDispatches,
    pendingSteerInterruptRecoveryByThreadIdRef,
  ]);
  const threadPlanCatalog = useThreadPlanCatalog(
    environmentId,
    useMemo(() => {
      const threadIds: ThreadId[] = [];
      if (activeThread?.id) {
        threadIds.push(activeThread.id);
      }
      const sourceThreadId = activeLatestTurn?.sourceProposedPlan?.threadId;
      if (sourceThreadId && sourceThreadId !== activeThread?.id) {
        threadIds.push(sourceThreadId);
      }
      return threadIds;
    }, [activeLatestTurn?.sourceProposedPlan?.threadId, activeThread?.id]),
  );
  const latestTurnSettled = isLatestTurnSettled(activeLatestTurn, activeThread?.session ?? null);
  const activeProjectRef = activeThread?.projectId
    ? scopeProjectRef(activeThread.environmentId, activeThread.projectId)
    : null;
  const activeProject = useStore(
    useMemo(() => createProjectSelectorByRef(activeProjectRef), [activeProjectRef]),
  );

  useEffect(() => {
    if (routeKind !== "server") {
      return;
    }
    // Desk can keep a hidden queue host mounted. Only a visible pane
    // starts the brief catch-up window when a reader returns.
    return retainThreadDetailSubscription(
      environmentId,
      threadId,
      pane.visible ? "timeline" : "observer",
    );
  }, [environmentId, pane.visible, routeKind, threadId]);

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const quotaConnectionStatus = useWsConnectionStatus();
  const savedRuntime = useSavedEnvironmentRuntimeStore((s) => s.byId[environmentId]);
  const activeEnvironmentUnavailable =
    environmentId !== primaryEnvironmentId && savedRuntime?.connectionState !== "connected";
  const activeEnvironmentUnavailableLabel = activeEnvironmentUnavailable
    ? (savedRuntime?.descriptor?.label ?? uiText("remote server", undefined, undefined, uiLocale))
    : null;
  const activeEnvironmentUnavailableState: EnvironmentUnavailableState | null =
    activeEnvironmentUnavailable
      ? {
          environmentId,
          label: activeEnvironmentUnavailableLabel!,
          connectionState:
            savedRuntime?.connectionState === "connecting"
              ? "connecting"
              : savedRuntime?.connectionState === "error"
                ? "error"
                : "disconnected",
        }
      : null;
  // Read cursors can point at a turn completed days before it was opened.
  // Track real visits in the active pane, even with the mobile drawer closed.
  const openedChatKey =
    pane.active && pane.visible && routeKind === "server" && serverThread?.id
      ? routeThreadKey
      : null;
  useEffect(() => {
    if (openedChatKey) useUiStateStore.getState().markThreadOpened(openedChatKey);
  }, [openedChatKey]);

  const activeThreadServerLastReadAt =
    routeKind === "server" ? serverThread?.lastReadAt : undefined;
  const activeEnvironmentSupportsServerReadState = Boolean(
    useServerConfig(environmentId)?.environment.capabilities?.serverReadState,
  );
  useEffect(() => {
    if (!pane.active || !pane.visible) return;
    if (!serverThread?.id) return;
    if (!latestTurnSettled) return;
    const targetCompletedAt = activeLatestTurn?.completedAt;
    if (!targetCompletedAt) return;
    const turnCompletedAt = Date.parse(targetCompletedAt);
    if (Number.isNaN(turnCompletedAt)) return;

    const effectiveReadAt =
      activeEnvironmentSupportsServerReadState && activeThreadServerLastReadAt !== undefined
        ? activeThreadServerLastReadAt
        : activeThreadLastVisitedAt;
    const lastReadMs = effectiveReadAt ? Date.parse(effectiveReadAt) : NaN;
    if (!Number.isNaN(lastReadMs) && lastReadMs >= turnCompletedAt) return;

    const markIfFocused = () => {
      if (typeof document !== "undefined") {
        if (document.visibilityState !== "visible") return;
        if (typeof document.hasFocus === "function" && !document.hasFocus()) return;
      }
      if (!activeEnvironmentSupportsServerReadState) {
        markThreadVisited(
          scopedThreadKey(scopeThreadRef(serverThread.environmentId, serverThread.id)),
          targetCompletedAt,
        );
      }
      const envApi = readEnvironmentApi(serverThread.environmentId);
      if (activeEnvironmentSupportsServerReadState && envApi?.orchestration.markThreadRead) {
        void envApi.orchestration
          .markThreadRead({
            threadId: serverThread.id,
            readAt: IsoDateTime.make(targetCompletedAt),
          })
          .catch(() => undefined);
      }
    };

    markIfFocused();
    if (typeof window === "undefined" || typeof document === "undefined") return;
    window.addEventListener("focus", markIfFocused);
    document.addEventListener("visibilitychange", markIfFocused);
    return () => {
      window.removeEventListener("focus", markIfFocused);
      document.removeEventListener("visibilitychange", markIfFocused);
    };
  }, [
    activeEnvironmentSupportsServerReadState,
    activeLatestTurn?.completedAt,
    activeThreadLastVisitedAt,
    activeThreadServerLastReadAt,
    latestTurnSettled,
    markThreadVisited,
    serverThread?.environmentId,
    serverThread?.id,
    pane.active,
    pane.visible,
  ]);

  const observedServerModelRef = useRef<{
    readonly threadKey: string;
    readonly serialized: string;
    readonly sessionInstanceId: ProviderInstanceId | null;
  } | null>(null);
  const serverThreadModelSelectionJson =
    routeKind === "server" && serverThread ? JSON.stringify(serverThread.modelSelection) : null;
  const serverSessionInstanceId =
    routeKind === "server" ? (serverThread?.session?.providerInstanceId ?? null) : null;
  useEffect(() => {
    if (routeKind !== "server" || !serverThread || serverThreadModelSelectionJson === null) {
      observedServerModelRef.current = null;
      return;
    }
    const previous = observedServerModelRef.current;
    observedServerModelRef.current = {
      threadKey: routeThreadKey,
      serialized: serverThreadModelSelectionJson,
      sessionInstanceId: serverSessionInstanceId,
    };
    if (
      previous === null ||
      previous.threadKey !== routeThreadKey ||
      !canReconcileComposerModelSelectionWithSession({
        sessionInstanceId: serverSessionInstanceId,
        targetInstanceId: serverThread.modelSelection.instanceId,
      })
    ) {
      return;
    }
    if (previous.serialized !== serverThreadModelSelectionJson) {
      useComposerDraftStore.getState().reconcileServerModelSelection(routeThreadRef);
      return;
    }
    if (previous.sessionInstanceId !== serverSessionInstanceId) {
      useComposerDraftStore
        .getState()
        .reconcileServerModelSelection(routeThreadRef, serverThread.modelSelection);
    }
  }, [
    routeKind,
    routeThreadKey,
    routeThreadRef,
    serverSessionInstanceId,
    serverThread,
    serverThreadModelSelectionJson,
  ]);

  const selectedProviderByThreadId = composerActiveProvider ?? null;
  const threadProvider =
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const primaryServerConfig = useServerConfig(environmentId);
  const serverConfig = primaryServerConfig;
  const isServerFollowUpQueue =
    isServerThread &&
    supportsServerFollowUpQueue(
      primaryServerConfig?.environment.capabilities ??
        readWorkspaceEnvironmentDescriptor(environmentId)?.capabilities,
    );
  const [expandedServerFollowUpIds, setExpandedServerFollowUpIds] = useState<
    Record<string, boolean>
  >({});
  const editingServerFollowUpRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly itemId: FollowUpQueueItemId;
  } | null>(null);
  const migratedLegacyQueueKeysRef = useRef(new Set<string>());
  const versionMismatch = uiPresentation.resolveServerConfigVersionMismatch(serverConfig);
  const versionMismatchDismissKey =
    versionMismatch && activeThread
      ? buildVersionMismatchDismissalKey(activeThread.environmentId, versionMismatch)
      : null;
  const [dismissedVersionMismatchKey, setDismissedVersionMismatchKey] = useState<string | null>(
    null,
  );
  const versionMismatchDismissed =
    versionMismatchDismissKey === dismissedVersionMismatchKey ||
    isVersionMismatchDismissed(versionMismatchDismissKey);
  const showVersionMismatchBanner =
    versionMismatch !== null && versionMismatchDismissKey !== null && !versionMismatchDismissed;
  const versionMismatchServerLabel = uiText("server", undefined, undefined, uiLocale);
  const composerBannerItems = useMemo<ComposerBannerStackItem[]>(() => {
    const items: ComposerBannerStackItem[] = [];
    if (unconfirmedEnqueue) {
      items.push({
        id: `unconfirmed-enqueue:${unconfirmedEnqueue.command.commandId}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: uiText("Queue delivery is unconfirmed.", undefined, undefined, uiLocale),
        description: uiText(
          "Check the queue and chat. Submit the unchanged draft to retry the same request. Dismissing this notice lets you queue a new request, which could duplicate the message.",
          undefined,
          undefined,
          uiLocale,
        ),
        dismissLabel: uiText("Dismiss queue delivery warning", undefined, undefined, uiLocale),
        onDismiss: () => {
          // Dismissals are animated. A delayed callback must not retire a
          // different receipt installed while that animation was running.
          setUnconfirmedEnqueue((current) => {
            if (current !== unconfirmedEnqueue) return current;
            current.reservation.release();
            return null;
          });
        },
      });
    }
    if (
      liveWork &&
      (liveWork?.unconfirmedAgentIds?.length || liveWork?.unconfirmedAgentIdsTruncated) &&
      isLiveWorkRuntimeCurrent(liveWork.runtimeId, activeThread?.session ?? null)
    ) {
      items.push({
        id: "unconfirmed-agent-status",
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: uiText(
          "Some agent status information is unavailable.",
          undefined,
          undefined,
          uiLocale,
        ),
      });
    }
    if (activeThread?.pendingRequestRetentionTruncated === true) {
      // Omission is presentation evidence, never permission to dismiss or
      // answer a request whose exact native owner is not currently shown.
      items.push({
        id: "pending-request-retention",
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: uiText("Some pending requests are not shown.", undefined, undefined, uiLocale),
      });
    }
    if (showVersionMismatchBanner && versionMismatch && versionMismatchDismissKey) {
      items.push({
        id: `version-mismatch:${versionMismatchDismissKey}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: uiText("Client and server versions differ", undefined, undefined, uiLocale),
        description: (
          <>
            {uiText("Client ", undefined, undefined, uiLocale)}
            {versionMismatch.clientVersion}
            {uiText(" is connected to ", undefined, undefined, uiLocale)}
            {versionMismatchServerLabel} {versionMismatch.serverVersion}
            {uiText(". Sync them if RPC calls or reconnects fail.", undefined, undefined, uiLocale)}
          </>
        ),
        dismissLabel: uiText("Dismiss version mismatch warning", undefined, undefined, uiLocale),
        onDismiss: () => {
          dismissVersionMismatch(versionMismatchDismissKey);
          setDismissedVersionMismatchKey(versionMismatchDismissKey);
        },
      });
    }
    return items;
  }, [
    unconfirmedEnqueue,
    setUnconfirmedEnqueue,
    liveWork,
    activeThread?.session,
    activeThread?.pendingRequestRetentionTruncated,
    showVersionMismatchBanner,
    versionMismatch,
    versionMismatchDismissKey,
    versionMismatchServerLabel,
    uiLocale,
  ]);
  const providerStatuses = serverConfig?.providers ?? EMPTY_PROVIDERS;
  const selectedProvider: ProviderDriverKind = resolveSelectableProvider(
    providerStatuses,
    selectedProviderByThreadId ?? threadProvider ?? ProviderDriverKind.make("codex"),
  );
  const threadRevertProvider: ProviderDriverKind | null = useMemo(() => {
    if (!activeThread) return null;
    if (activeThread.session?.provider) {
      return activeThread.session.provider;
    }
    const instanceId = activeThread.modelSelection.instanceId;
    const matchedStatus = providerStatuses.find((status) => status.instanceId === instanceId);
    if (matchedStatus) {
      return matchedStatus.driver;
    }
    if (isProviderDriverKind(instanceId)) {
      return instanceId;
    }
    return null;
  }, [activeThread, providerStatuses]);
  const canRevertThreadProvider =
    threadRevertProvider !== null && providerSupportsConversationRollback(threadRevertProvider);
  const phase = derivePhase(activeThread?.session ?? null);
  const connectingOwner = connectingStopOwner(activeThread ?? undefined);
  const preparationOwner = preparationStopOwner(activeThread);
  const priorAcceptedPreparation =
    activeStopKey === null ? undefined : acceptedPreparationStops.get(activeStopKey);
  const acceptedPreparationStop =
    priorAcceptedPreparation !== undefined &&
    samePreparationStopIntent(priorAcceptedPreparation, activeThread);
  // A full bounded receipt table must never prevent a user from stopping work.
  const stopInFlight = pendingStopRequest || acceptedPreparationStop;
  useEffect(() => {
    if (activeStopKey === null || !priorAcceptedPreparation || acceptedPreparationStop) return;
    setAcceptedPreparationStops((current) => {
      if (current.get(activeStopKey) !== priorAcceptedPreparation) return current;
      const next = new Map(current);
      next.delete(activeStopKey);
      return next;
    });
  }, [
    activeStopKey,
    priorAcceptedPreparation,
    acceptedPreparationStop,
    setAcceptedPreparationStops,
  ]);
  const hasConnectingStop = connectingOwner !== null;
  const isProviderConnecting = phase === "connecting";
  const isComposerConnecting = isProviderConnecting;
  const threadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  // Native runtime identity survives renderer reconnects but changes when the
  // provider process is replaced. Do not use connection banners or parent-turn
  // completion as evidence that independently running children have ended.
  const subagentRuntimeId = activeThread?.session?.subagentRuntimeId;
  const subagentSessionStatus = activeThread?.session?.orchestrationStatus;
  const subagentRuntimeSession = useMemo(
    () =>
      subagentSessionStatus
        ? {
            subagentRuntimeId,
            orchestrationStatus: subagentSessionStatus,
          }
        : null,
    [subagentRuntimeId, subagentSessionStatus],
  );
  const unstartedFailureMessagesRef = useRef<
    ReadonlyArray<Pick<ChatMessage, "id" | "role" | "turnId" | "createdAt">>
  >([]);
  const unstartedFailureMessages = useMemo(() => {
    const messages = activeThread?.messages ?? [];
    const next: Array<Pick<ChatMessage, "id" | "role" | "turnId" | "createdAt">> = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (message.turnId !== null && message.turnId !== undefined) break;
      if (message.role !== "user") continue;
      next.push({ id: message.id, role: message.role, turnId: null, createdAt: message.createdAt });
    }
    next.reverse();
    const previous = unstartedFailureMessagesRef.current;
    if (
      previous.length === next.length &&
      previous.every(
        (message, index) =>
          message.id === next[index]!.id &&
          message.role === next[index]!.role &&
          message.turnId === next[index]!.turnId &&
          message.createdAt === next[index]!.createdAt,
      )
    )
      return previous;
    // Assistant text deltas do not change accepted-message identity. Reuse
    // this metadata-only suffix so they cannot invalidate the work-log fold.
    unstartedFailureMessagesRef.current = next;
    return next;
  }, [activeThread?.messages]);
  const workLogEntries = useMemo(() => {
    const turnId = activeLatestTurn?.turnId;
    return uiPresentation.deriveWorkLogEntries(threadActivities, turnId, {
      showLiveMcpProgress: activeLatestTurn?.state === "running",
      includeUnscopedCompaction: true,
      unstartedTurnFailures: {
        messages: unstartedFailureMessages,
        latestTurn: activeLatestTurn,
      },
    });
  }, [activeLatestTurn, unstartedFailureMessages, threadActivities, uiPresentation]);
  const subagentEntries = useMemo(() => {
    const turnId = activeLatestTurn?.turnId;
    return uiPresentation.deriveSubagentWorkEntries(threadActivities, turnId, {
      runtimeSession: subagentRuntimeSession,
      ...(turnId && activeLatestTurn?.state !== "running"
        ? { terminalTurnIds: new Set([turnId]) }
        : {}),
    });
  }, [
    activeLatestTurn?.state,
    activeLatestTurn?.turnId,
    threadActivities,
    subagentRuntimeSession,
    uiPresentation,
  ]);
  const activeSubagentEntries = useMemo(
    () =>
      isLiveWorkRuntimeCurrent(liveWork?.runtimeId, subagentRuntimeSession) &&
      liveWork?.agentCount === 0
        ? []
        : uiPresentation.deriveActiveSubagentWorkEntries(
            threadActivities,
            activeLatestTurn?.state === "running" ? activeLatestTurn.turnId : null,
            { runtimeSession: subagentRuntimeSession, liveWork },
          ),
    [
      activeLatestTurn?.state,
      activeLatestTurn?.turnId,
      threadActivities,
      subagentRuntimeSession,
      liveWork,
      uiPresentation,
    ],
  );
  const codexRecovery = useMemo(
    () =>
      deriveCodexRecoveryPresentation({
        thread: activeThread,
        activities: threadActivities,
        activeSubagents: activeSubagentEntries,
      }),
    [activeThread, threadActivities, activeSubagentEntries],
  );
  const hasRecoveryStop = codexRecovery !== null || preparationOwner !== null;
  const backgroundStopOwner = useMemo(
    () => backgroundWorkStopOwner(activeThread, liveWork),
    [activeThread, liveWork],
  );
  const hasBackgroundStop = backgroundStopOwner !== null;
  const pendingApprovals = useMemo(
    () => derivePendingApprovals(threadActivities),
    [threadActivities],
  );
  const pendingUserInputs = useMemo(
    () => derivePendingUserInputs(threadActivities),
    [threadActivities],
  );
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingUserInputOwnerRef = useRef({
    environmentId,
    threadId: activeThreadId,
    prompt: activePendingUserInput,
  });
  activePendingUserInputOwnerRef.current = {
    environmentId,
    threadId: activeThreadId,
    prompt: activePendingUserInput,
  };
  const activePendingDraftAnswers = useMemo(
    () =>
      activePendingUserInput
        ? (pendingUserInputAnswersByRequestId[activePendingUserInput.requestId] ??
          EMPTY_PENDING_USER_INPUT_ANSWERS)
        : EMPTY_PENDING_USER_INPUT_ANSWERS,
    [activePendingUserInput, pendingUserInputAnswersByRequestId],
  );
  const activePendingQuestionIndex = activePendingUserInput
    ? (pendingUserInputQuestionIndexByRequestId[activePendingUserInput.requestId] ?? 0)
    : 0;
  const activePendingProgress = useMemo(
    () =>
      activePendingUserInput
        ? derivePendingUserInputProgress(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
            activePendingQuestionIndex,
            activePendingUserInput.supportsUnanswered === true,
          )
        : null,
    [activePendingDraftAnswers, activePendingQuestionIndex, activePendingUserInput],
  );
  const activePendingResolvedResponse = useMemo(
    () =>
      activePendingUserInput
        ? buildPendingUserInputResponse(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
            activePendingUserInput.supportsUnanswered === true,
          )
        : null,
    [activePendingDraftAnswers, activePendingUserInput],
  );
  const activePendingResolvedAnswers = activePendingResolvedResponse?.answers ?? null;
  const activePendingIsResponding = activePendingUserInput
    ? respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;
  const serverSnoozedUserInputRequestIds = useStore((state) =>
    selectSnoozedUserInputRequestIds(
      state,
      routeKind === "server" && serverThread
        ? scopeThreadRef(environmentId, serverThread.id)
        : null,
    ),
  );
  const activePendingAutoResolutionSnoozed = activePendingUserInput
    ? snoozedUserInputRequestIds.includes(activePendingUserInput.requestId) ||
      serverSnoozedUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;

  useEffect(() => {
    const liveRequestIds = new Set(pendingUserInputs.map((request) => String(request.requestId)));
    for (const requestId of snoozedUserInputRequestIdsRef.current) {
      if (!liveRequestIds.has(requestId)) {
        snoozedUserInputRequestIdsRef.current.delete(requestId);
      }
    }
    setSnoozedUserInputRequestIds((existing) =>
      existing.filter((requestId) => liveRequestIds.has(String(requestId))),
    );
  }, [pendingUserInputs]);
  const sidebarProposedPlan = useMemo(
    () =>
      findSidebarProposedPlan({
        threads: threadPlanCatalog,
        latestTurn: activeLatestTurn,
        latestTurnSettled,
        threadId: activeThread?.id ?? null,
      }),
    [activeLatestTurn, activeThread?.id, latestTurnSettled, threadPlanCatalog],
  );
  const activePlan = useMemo(
    () => deriveActivePlanState(threadActivities, activeLatestTurn?.turnId ?? undefined),
    [activeLatestTurn?.turnId, threadActivities],
  );
  // Match the provider's dedicated todo chip semantics: the latest non-empty
  // checklist is visible only for its currently running turn and yields to
  // blocking approval/question UI. Completed steps remain visible until the
  // turn settles, at which point the compact control disappears entirely.
  const composerActivePlan =
    phase === "running" &&
    activeLatestTurn?.turnId != null &&
    activePlan?.turnId === activeLatestTurn.turnId &&
    pendingApprovals.length === 0 &&
    pendingUserInputs.length === 0
      ? activePlan
      : null;
  const planSidebarLabel = uiText("Plan", undefined, undefined, uiLocale);
  const activePendingApproval = pendingApprovals[0] ?? null;
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isSendBusy,
    serverAcknowledgedLocalDispatch,
  } = useLocalDispatchState({
    activeThread,
    activeLatestTurn,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError: activeThread?.error,
  });
  // Authored plan documents retain their exportable side panel only while the
  // thread is idle. Local dispatch covers the projection-acknowledgement gap;
  // after acknowledgement, the canonical session/latest-turn state keeps an
  // old or source plan hidden for the entire runtime turn. This is deliberately
  // presentation-only: it must not persist an explicit `false` preference that
  // would disable auto-open for a future authored plan.
  const runtimeTurnBlocksPlanSidebar =
    isSendBusy || phase === "running" || (activeLatestTurn !== null && !latestTurnSettled);
  const visibleSidebarProposedPlan = runtimeTurnBlocksPlanSidebar ? null : sidebarProposedPlan;
  const hasPlanSidebarContent = visibleSidebarProposedPlan !== null;
  useEffect(() => {
    if (serverAcknowledgedLocalDispatch && !sharedChatRuntime) {
      setSendInFlight(false);
      // The queue IO owner releases its shared gate in finally. A projection
      // ACK can precede completion and must not unlock another pane's dispatch.
    }
  }, [serverAcknowledgedLocalDispatch, setSendInFlight, sharedChatRuntime]);
  const isWorking =
    phase === "running" || isSendBusy || isComposerConnecting || isRevertingCheckpoint;
  const activeWorkStartedAt = deriveActiveWorkStartedAt(
    activeLatestTurn,
    activeThread?.session ?? null,
    localDispatchStartedAt,
  );
  useEffect(() => {
    attachmentPreviewHandoffByMessageIdRef.current = attachmentPreviewHandoffByMessageId;
  }, [attachmentPreviewHandoffByMessageId]);
  const clearAttachmentPreviewHandoff = useCallback(
    (messageId: MessageId, previewUrls?: ReadonlyArray<string>) => {
      delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
      const currentPreviewUrls =
        previewUrls ?? attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
      setAttachmentPreviewHandoffByMessageId((existing) => {
        if (!(messageId in existing)) {
          return existing;
        }
        const next = { ...existing };
        delete next[messageId];
        attachmentPreviewHandoffByMessageIdRef.current = next;
        return next;
      });
      for (const previewUrl of currentPreviewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    },
    [],
  );
  const clearAttachmentPreviewHandoffs = useCallback(() => {
    attachmentPreviewPromotionInFlightByMessageIdRef.current = {};
    for (const previewUrls of Object.values(attachmentPreviewHandoffByMessageIdRef.current)) {
      for (const previewUrl of previewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    attachmentPreviewHandoffByMessageIdRef.current = {};
    setAttachmentPreviewHandoffByMessageId({});
  }, []);
  useEffect(() => {
    return () => {
      clearAttachmentPreviewHandoffs();
      for (const message of optimisticUserMessagesRef.current) {
        revokeUserMessagePreviewUrls(message);
      }
      if (!sharedChatRuntime) {
        for (const items of Object.values(followUpQueueByThreadIdRef.current)) {
          for (const item of items) {
            revokeQueuedFollowUpPreviewUrls(item);
          }
        }
      }
    };
  }, [clearAttachmentPreviewHandoffs, sharedChatRuntime, followUpQueueByThreadIdRef]);
  const handoffAttachmentPreviews = useCallback((messageId: MessageId, previewUrls: string[]) => {
    if (previewUrls.length === 0) return;

    const previousPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
    for (const previewUrl of previousPreviewUrls) {
      if (!previewUrls.includes(previewUrl)) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    setAttachmentPreviewHandoffByMessageId((existing) => {
      const next = {
        ...existing,
        [messageId]: previewUrls,
      };
      attachmentPreviewHandoffByMessageIdRef.current = next;
      return next;
    });
  }, []);
  const serverMessages = activeThread?.messages;
  useEffect(() => {
    if (typeof Image === "undefined" || !serverMessages || serverMessages.length === 0) {
      return;
    }

    const cleanups: Array<() => void> = [];

    for (const [messageId, handoffPreviewUrls] of Object.entries(
      attachmentPreviewHandoffByMessageId,
    )) {
      if (attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId]) {
        continue;
      }

      const serverMessage = serverMessages.find(
        (message) => message.id === messageId && message.role === "user",
      );
      if (!serverMessage?.attachments || serverMessage.attachments.length === 0) {
        continue;
      }

      const serverPreviewUrls = serverMessage.attachments.flatMap((attachment) =>
        attachment.type === "image" && attachment.previewUrl ? [attachment.previewUrl] : [],
      );
      if (
        serverPreviewUrls.length === 0 ||
        serverPreviewUrls.length !== handoffPreviewUrls.length ||
        serverPreviewUrls.some((previewUrl) => previewUrl.startsWith("blob:"))
      ) {
        continue;
      }

      attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId] = true;

      let cancelled = false;
      const imageInstances: HTMLImageElement[] = [];

      const preloadServerPreviews = Promise.all(
        serverPreviewUrls.map(
          (previewUrl) =>
            new Promise<void>((resolve, reject) => {
              const image = new Image();
              imageInstances.push(image);
              const handleLoad = () => resolve();
              const handleError = () =>
                reject(new Error(`Failed to load server preview for ${messageId}.`));
              image.addEventListener("load", handleLoad, { once: true });
              image.addEventListener("error", handleError, { once: true });
              image.src = previewUrl;
            }),
        ),
      );

      void preloadServerPreviews
        .then(() => {
          if (cancelled) {
            return;
          }
          clearAttachmentPreviewHandoff(messageId as MessageId, handoffPreviewUrls);
        })
        .catch(() => {
          if (!cancelled) {
            delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
          }
        });

      cleanups.push(() => {
        cancelled = true;
        delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
        for (const image of imageInstances) {
          image.src = "";
        }
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [attachmentPreviewHandoffByMessageId, clearAttachmentPreviewHandoff, serverMessages]);
  // Only an existing assistant's text can differ from this layout. Historical
  // work, turn membership, failed user rows and slot boundaries do not depend
  // on those bytes. Keep the canonical thread for every non-layout consumer.
  const timelineWindow = useStore((state) =>
    routeKind === "server"
      ? state.environmentStateById[environmentId]?.messageWindowByThreadId[threadId]
      : undefined,
  );
  const layoutMessages = timelineWindow?.base ?? serverMessages;
  // Hidden mounted panes do not need interim Markdown paints. Their complete
  // text stays in the store and is immediately available on reveal. Control
  // events, terminal replacements and all send/steer receipts stay live.
  const liveMessage = pane.visible ? timelineWindow?.live : null;
  const reflowAcp = Boolean(
    liveMessage &&
    timelineWindow &&
    hasAcpMarkdownNeighbor(liveMessage.id, timelineWindow.positions),
  );
  const timelineMessages = useMemo(() => {
    const messages = layoutMessages ?? [];
    const serverMessagesWithPreviewHandoff =
      Object.keys(attachmentPreviewHandoffByMessageId).length === 0
        ? messages
        : // Spread only fires for the few messages that actually changed;
          // unchanged ones early-return their original reference.
          // In-place mutation would break React's immutable state contract.
          // oxlint-disable-next-line no-map-spread
          messages.map((message) => {
            if (
              message.role !== "user" ||
              !message.attachments ||
              message.attachments.length === 0
            ) {
              return message;
            }
            const handoffPreviewUrls = attachmentPreviewHandoffByMessageId[message.id];
            if (!handoffPreviewUrls || handoffPreviewUrls.length === 0) {
              return message;
            }

            let changed = false;
            let imageIndex = 0;
            const attachments = message.attachments.map((attachment) => {
              if (attachment.type !== "image") {
                return attachment;
              }
              const handoffPreviewUrl = handoffPreviewUrls[imageIndex];
              imageIndex += 1;
              if (!handoffPreviewUrl || attachment.previewUrl === handoffPreviewUrl) {
                return attachment;
              }
              changed = true;
              return {
                ...attachment,
                previewUrl: handoffPreviewUrl,
              };
            });

            return changed ? { ...message, attachments } : message;
          });

    // Optimistic rows are renderer-local and therefore need the same canonical
    // environment/thread ownership as persisted messages. Route effects run
    // after paint, so gate synchronously here as well: two environments may
    // legitimately reuse the same provider-independent ThreadId.
    const optimistic = optimisticOwner === routeThreadKey ? optimisticUserMessages : [];
    if (optimistic.length === 0 && outbox.rows.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    // A rejection may arrive before React has even committed the optimistic
    // insert. Prefer the durable server projection, then the retained failure,
    // then the local in-flight row. Never paint two copies of one identity.
    const seen = new Set(serverMessagesWithPreviewHandoff.map((message) => message.id));
    const pendingMessages: ChatMessage[] = [];
    for (const { message } of outbox.rows) {
      if (!seen.has(message.id)) pendingMessages.push(message);
      seen.add(message.id);
    }
    for (const message of optimistic) {
      if (!seen.has(message.id)) pendingMessages.push(message);
    }
    if (pendingMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    return [...serverMessagesWithPreviewHandoff, ...pendingMessages];
  }, [
    layoutMessages,
    attachmentPreviewHandoffByMessageId,
    optimisticUserMessages,
    optimisticOwner,
    routeThreadKey,
    outbox,
  ]);
  const failedUserMessageIds = useMemo(
    () => deriveFailedUserMessageIds({ messages: timelineMessages, activities: threadActivities }),
    [timelineMessages, threadActivities],
  );
  const historicalWorkLogSummariesByTurnId = useMemo(
    () =>
      uiPresentation.deriveHistoricalWorkLogSummaries({
        messages: timelineMessages,
        activities: threadActivities,
        currentTurnEntries: workLogEntries,
        latestTurnId: activeLatestTurn?.turnId ?? null,
        runtimeSession: subagentRuntimeSession,
      }),
    [
      activeLatestTurn?.turnId,
      threadActivities,
      timelineMessages,
      workLogEntries,
      subagentRuntimeSession,
      uiPresentation,
    ],
  );
  const visualizations = useThreadVisualizations({
    environmentId,
    threadId: isServerThread && serverThreadDetailHydrated ? threadId : null,
    foreground: pane.visible,
    activities: threadActivities,
    completedTurnId: activeLatestTurn?.completedAt ? activeLatestTurn.turnId : null,
  });
  const visualizationPane = useVisualizationScope(
    environmentId,
    threadId,
    pane.visible && pendingApprovals.length === 0 && pendingUserInputs.length === 0,
    pane.active,
  );
  // Consecutive ACP segments can become one Markdown block as text
  // arrives. Reconsider their placement without folding old tool logs.
  const acpMessage = reflowAcp ? liveMessage : null;
  const positions = timelineWindow?.positions;
  const entryMessages = useMemo(() => {
    const index = acpMessage && positions?.get(acpMessage.id);
    return acpMessage && index != null
      ? timelineMessages.with(index, acpMessage)
      : timelineMessages;
  }, [timelineMessages, acpMessage, positions]);
  const timelineEntries = useMemo(
    () =>
      deriveTimelineEntries(
        entryMessages,
        activeThread?.proposedPlans ?? [],
        [...workLogEntries, ...subagentEntries],
        visualizations.entries,
        threadActivities,
      ),
    [
      activeThread?.proposedPlans,
      entryMessages,
      workLogEntries,
      subagentEntries,
      visualizations.entries,
      threadActivities,
    ],
  );
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  const { turnDiffSummaryByAssistantMessageId, turnDiffSummaryByTurnId } = useMemo(() => {
    const byMessageId = new Map<MessageId, TurnDiffSummary>();
    const byTurnId = new Map<TurnId, TurnDiffSummary>();
    for (const summary of turnDiffSummaries) {
      byTurnId.set(summary.turnId, summary);
      if (summary.assistantMessageId) {
        byMessageId.set(summary.assistantMessageId, summary);
      }
    }
    return {
      turnDiffSummaryByAssistantMessageId: byMessageId,
      turnDiffSummaryByTurnId: byTurnId,
    };
  }, [turnDiffSummaries]);
  const revertTurnCountByUserMessageId = useMemo(() => {
    const byUserMessageId = new Map<MessageId, number>();
    if (!activeThreadId || !canRevertThreadProvider) return byUserMessageId;
    for (let index = 0; index < timelineEntries.length; index += 1) {
      const entry = timelineEntries[index];
      if (!entry || entry.kind !== "message" || entry.message.role !== "user") {
        continue;
      }

      let matchedSummary: TurnDiffSummary | undefined;
      for (let nextIndex = index + 1; nextIndex < timelineEntries.length; nextIndex += 1) {
        const nextEntry = timelineEntries[nextIndex];
        if (!nextEntry || nextEntry.kind !== "message") {
          continue;
        }
        if (nextEntry.message.role === "user") {
          break;
        }
        const summary = turnDiffSummaryByAssistantMessageId.get(nextEntry.message.id);
        if (summary) {
          matchedSummary = summary;
          break;
        }
      }
      if (!matchedSummary && entry.message.turnId) {
        matchedSummary = turnDiffSummaryByTurnId.get(entry.message.turnId);
      }
      if (!matchedSummary) {
        continue;
      }
      const turnCount =
        matchedSummary.checkpointTurnCount ??
        inferredCheckpointTurnCountByTurnId[matchedSummary.turnId];
      if (typeof turnCount !== "number") {
        continue;
      }
      byUserMessageId.set(entry.message.id, Math.max(0, turnCount - 1));
    }

    return byUserMessageId;
  }, [
    activeThreadId,
    canRevertThreadProvider,
    inferredCheckpointTurnCountByTurnId,
    timelineEntries,
    turnDiffSummaryByAssistantMessageId,
    turnDiffSummaryByTurnId,
  ]);

  const completionSummary = useMemo(
    () => uiPresentation.deriveTurnCompletionSummary({ thread: activeThread, liveWork }),
    [activeThread, liveWork, uiPresentation],
  );
  const completionDividerAfterEntryId = useMemo(() => {
    if (!latestTurnSettled) return null;
    if (!completionSummary) return null;
    return deriveCompletionDividerAfterEntryId(timelineEntries, activeLatestTurn);
  }, [activeLatestTurn, completionSummary, latestTurnSettled, timelineEntries]);
  const gitCwd =
    activeThread?.projectId === null
      ? null
      : (activeThread?.worktreePath ?? activeProject?.cwd ?? null);
  const keybindings = useDeviceKeybindings();
  const availableEditors = useServerAvailableEditors();
  const terminal = useServerTerminal();
  // Prefer an instance-id match so a custom Codex instance (e.g.
  // `codex_personal`) surfaces its own status/message in the banner rather
  // than the default Codex's. Falls back to first-match-by-kind when no
  // saved instance id is available or the instance no longer exists.
  const activeProviderInstanceId =
    activeThread?.session?.providerInstanceId ??
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const activeProviderStatus = useMemo(() => {
    if (activeProviderInstanceId) {
      return (
        providerStatuses.find((status) => status.instanceId === activeProviderInstanceId) ?? null
      );
    }
    const defaultInstanceId = defaultInstanceIdForDriver(selectedProvider);
    return providerStatuses.find((status) => status.instanceId === defaultInstanceId) ?? null;
  }, [activeProviderInstanceId, providerStatuses, selectedProvider]);
  const activeProviderLiveSteerSupported =
    activeProviderStatus?.runtimeCapabilities?.liveSteer === "supported";
  const goalControlsSupported =
    isServerThread &&
    activeProviderStatus?.driver === "codex" &&
    activeProviderStatus.runtimeCapabilities?.threadGoals === "supported";
  const openThreadGoalDialog = useCallback(
    (input?: {
      readonly mode?: ThreadGoalDialogMode;
      readonly seedObjective?: string | null;
      readonly confirmReplacement?: boolean;
    }) => {
      if (!goalControlsSupported) return;
      setThreadGoalDialog((current) => ({
        open: true,
        revision: current.revision + 1,
        mode: input?.mode ?? ((activeThread?.goal ?? null) === null ? "edit" : "summary"),
        seedObjective: input?.seedObjective ?? null,
        confirmReplacement: input?.confirmReplacement ?? false,
      }));
    },
    [activeThread?.goal, goalControlsSupported],
  );
  const closeThreadGoalDialog = useCallback(() => {
    setThreadGoalDialog((current) =>
      current.open
        ? {
            ...current,
            open: false,
          }
        : current,
    );
  }, []);

  useEffect(() => {
    closeThreadGoalDialog();
  }, [closeThreadGoalDialog, routeThreadKey]);

  const setThreadGoal = useCallback(
    async (patch: ThreadGoalSetPatch) => {
      if (!activeThread || !goalControlsSupported) {
        throw new LocalChatActionError("The current provider does not support thread goals.");
      }
      const api = readEnvironmentApi(activeThread.environmentId);
      if (!api) {
        throw new LocalChatActionError("Cafe Code is not connected.");
      }
      await api.orchestration.dispatchCommand({
        type: "thread.goal.set",
        commandId: newCommandId(),
        threadId: activeThread.id,
        ...(patch.objective !== undefined ? { objective: patch.objective } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.tokenBudget !== undefined ? { tokenBudget: patch.tokenBudget } : {}),
        ...(patch.replaceExisting !== undefined ? { replaceExisting: patch.replaceExisting } : {}),
        expectedUpdatedAt:
          patch.expectedUpdatedAt !== undefined
            ? patch.expectedUpdatedAt
            : (activeThread.goal?.updatedAt ?? null),
        createdAt: new Date().toISOString(),
      });
    },
    [activeThread, goalControlsSupported],
  );

  const clearThreadGoal = useCallback(async () => {
    if (!activeThread || !goalControlsSupported) {
      throw new LocalChatActionError("The current provider does not support thread goals.");
    }
    const api = readEnvironmentApi(activeThread.environmentId);
    if (!api) {
      throw new LocalChatActionError("Cafe Code is not connected.");
    }
    await api.orchestration.dispatchCommand({
      type: "thread.goal.clear",
      commandId: newCommandId(),
      threadId: activeThread.id,
      expectedUpdatedAt: activeThread.goal?.updatedAt ?? null,
      createdAt: new Date().toISOString(),
    });
  }, [activeThread, goalControlsSupported]);
  const activeProviderLiveSteerAvailable = isLiveSteerAvailableForThread({
    liveSteerSupported: activeProviderLiveSteerSupported,
    provider: activeThread?.session?.provider ?? null,
    activeTurnId: activeThread?.session?.activeTurnId ?? null,
    latestTurn: activeLatestTurn,
  });
  const resolveQueuedFollowUpThread = useCallback((item: FollowUpQueueItem): Thread | undefined => {
    return selectThreadByRef(
      useStore.getState(),
      scopeThreadRef(item.environmentId, item.threadId),
    );
  }, []);
  const resolveProjectForThread = useCallback(
    (thread: Thread) =>
      thread.projectId === null
        ? undefined
        : selectProjectByRef(
            useStore.getState(),
            scopeProjectRef(thread.environmentId, thread.projectId),
          ),
    [],
  );
  const isThreadEnvironmentUnavailable = useCallback(
    (thread: Thread): boolean =>
      thread.environmentId !== primaryEnvironmentId &&
      getSavedEnvironmentRuntimeState(thread.environmentId)?.connectionState !== "connected",
    [primaryEnvironmentId],
  );
  const serverFollowUpItems = useMemo(
    () => (isServerFollowUpQueue ? (activeThread?.queuedFollowUps ?? []) : []),
    [isServerFollowUpQueue, activeThread?.queuedFollowUps],
  );
  const serverFollowUpItemById = useMemo(
    () =>
      new Map<string, (typeof serverFollowUpItems)[number]>(
        serverFollowUpItems.map((item) => [item.id, item] as const),
      ),
    [serverFollowUpItems],
  );
  const serverFollowUpQueuePaused =
    isServerFollowUpQueue && activeThread?.followUpQueuePaused === true;
  const mappedServerFollowUpItems = useMemo<FollowUpQueueItem[]>(() => {
    if (!isServerFollowUpQueue || !activeThread || serverFollowUpItems.length === 0) {
      return EMPTY_FOLLOW_UP_QUEUE;
    }
    return serverFollowUpItems.map((item) => {
      const matchedProvider = providerStatuses.find(
        (status) => status.instanceId === item.modelSelection.instanceId,
      );
      const driverKind =
        matchedProvider?.driver ??
        (isProviderDriverKind(item.modelSelection.instanceId)
          ? item.modelSelection.instanceId
          : ProviderDriverKind.make("codex"));
      return {
        id: item.id,
        environmentId: activeThread.environmentId,
        threadId: activeThread.id,
        queuedAt: item.queuedAt,
        expanded: expandedServerFollowUpIds[item.id] === true,
        blockedReason: formatServerFollowUpBlockedReason(
          item.blockedCode,
          item.blockedReason,
          uiLocale,
        ),
        promptText: item.promptText,
        images: composerImagesFromQueuedFollowUp(activeThread.environmentId, item.attachments),
        files: filesFromQueuedFollowUp(item.attachments),
        provider: driverKind,
        model: item.modelSelection.model,
        providerModels: matchedProvider?.models ?? [],
        promptEffort: null,
        modelSelection: item.modelSelection,
        runtimeMode: item.runtimeMode,
        interactionMode: item.interactionMode,
        ...(item.deliveryPriority !== undefined ? { deliveryPriority: item.deliveryPriority } : {}),
        ...(item.axiomWebEnabled !== undefined ? { axiomWebEnabled: item.axiomWebEnabled } : {}),
        ...(item.axiomCommand !== undefined ? { axiomCommand: item.axiomCommand } : {}),
        ...(item.axiomMcpRevision !== undefined ? { axiomMcpRevision: item.axiomMcpRevision } : {}),
      };
    });
  }, [
    isServerFollowUpQueue,
    activeThread,
    serverFollowUpItems,
    providerStatuses,
    expandedServerFollowUpIds,
    uiLocale,
  ]);
  const activeFollowUpQueue = useMemo(() => {
    if (activeThreadId === null) {
      return EMPTY_FOLLOW_UP_QUEUE;
    }
    const legacyItems = (followUpQueueByThreadId[activeThreadId] ?? EMPTY_FOLLOW_UP_QUEUE).filter(
      (item) => item.environmentId === environmentId,
    );
    if (!isServerFollowUpQueue) {
      return legacyItems;
    }
    if (legacyItems.length === 0) {
      return mappedServerFollowUpItems;
    }
    if (mappedServerFollowUpItems.length === 0) {
      return legacyItems;
    }
    const serverIds = new Set(mappedServerFollowUpItems.map((item) => item.id));
    return [
      ...mappedServerFollowUpItems,
      ...legacyItems.filter((item) => Boolean(item.automaticSteerRetry) || !serverIds.has(item.id)),
    ];
  }, [
    activeThreadId,
    environmentId,
    followUpQueueByThreadId,
    isServerFollowUpQueue,
    mappedServerFollowUpItems,
  ]);
  // An automatic steer retry keeps its saved message in the timeline while the
  // queue still owns delivery. Mark that bubble so it does not read as delivered.
  const awaitingDeliveryMessageIds = useMemo<ReadonlySet<MessageId>>(() => {
    const ids = new Set<MessageId>();
    for (const item of activeFollowUpQueue) {
      if (item.automaticSteerRetry) ids.add(item.automaticSteerRetry.sourceMessageId);
    }
    return ids;
  }, [activeFollowUpQueue]);
  const retainedFollowUpThreadRefs = useMemo(() => {
    const refs: ScopedThreadRef[] = [];
    const seen = new Set<string>();
    const pushRef = (ref: ScopedThreadRef) => {
      const key = scopedThreadKey(ref);
      if (seen.has(key)) return;
      seen.add(key);
      refs.push(ref);
    };

    for (const items of Object.values(followUpQueueByThreadId)) {
      const firstItem = items[0];
      if (firstItem) {
        pushRef(scopeThreadRef(firstItem.environmentId, firstItem.threadId));
      }
    }
    for (const pending of Object.values(queuedFollowUpPendingDispatchByThreadId)) {
      pushRef(scopeThreadRef(pending.environmentId, pending.threadId));
    }
    for (const recovery of Object.values(pendingSteerInterruptRecoveryByThreadId)) {
      pushRef(scopeThreadRef(recovery.environmentId, recovery.threadId));
    }
    for (const pending of Object.values(pendingSteerDispatchByMessageId)) {
      pushRef(scopeThreadRef(pending.environmentId, pending.threadId));
    }
    return refs;
  }, [
    followUpQueueByThreadId,
    pendingSteerDispatchByMessageId,
    pendingSteerInterruptRecoveryByThreadId,
    queuedFollowUpPendingDispatchByThreadId,
  ]);
  const totalFollowUpQueueLength = useMemo(
    () => Object.values(followUpQueueByThreadId).reduce((total, items) => total + items.length, 0),
    [followUpQueueByThreadId],
  );
  useEffect(() => {
    if (retainedFollowUpThreadRefs.length === 0) {
      return;
    }
    const releases = retainedFollowUpThreadRefs.map((ref) =>
      retainThreadDetailSubscription(ref.environmentId, ref.threadId),
    );
    return () => {
      for (const release of releases) {
        release();
      }
    };
  }, [retainedFollowUpThreadRefs]);
  useEffect(() => {
    const pendingEntries = Object.entries(queuedFollowUpPendingDispatchByThreadId);
    if (pendingEntries.length === 0) {
      return;
    }

    let changed = false;
    const nextPending: Record<string, QueuedFollowUpPendingDispatch> = {};
    const state = useStore.getState();
    for (const [threadId, pending] of pendingEntries) {
      const thread = selectThreadByRef(
        state,
        scopeThreadRef(pending.environmentId, pending.threadId),
      );
      if (
        !thread ||
        hasQueuedFollowUpDispatchBeenObserved({
          messageId: pending.messageId,
          dispatchedAt: pending.dispatchedAt,
          thread,
        })
      ) {
        changed = true;
        continue;
      }
      nextPending[threadId] = pending;
    }

    if (!changed) {
      return;
    }
    queuedFollowUpPendingDispatchByThreadIdRef.current = nextPending;
    setQueuedFollowUpPendingDispatchByThreadId(nextPending);
  }, [
    watchedQueueAndSteerThreads,
    queuedFollowUpPendingDispatchByThreadId,
    queuedFollowUpPendingDispatchByThreadIdRef,
    setQueuedFollowUpPendingDispatchByThreadId,
  ]);
  const activeQueueTurnId = activeThread?.session?.activeTurnId ?? null;
  const followUpQueuePhase = resolveFollowUpQueuePhase({
    phase,
    latestTurn: activeLatestTurn,
    activeTurnId: activeQueueTurnId,
    sessionUpdatedAt: activeThread?.session?.updatedAt ?? null,
  });
  const followUpQueueUiIdle = followUpQueuePhase !== "running";
  const followUpQueueVisibleWorking =
    followUpQueuePhase === "running" || isComposerConnecting || isRevertingCheckpoint;
  const firstActiveFollowUpQueueItem = activeFollowUpQueue[0] ?? null;
  const firstActiveAutomaticSteerRetryBlocker =
    activeThread !== undefined && firstActiveFollowUpQueueItem !== null
      ? resolveAutomaticSteerRetryBlocker({
          item: firstActiveFollowUpQueueItem,
          thread: activeThread,
          phase: followUpQueuePhase,
        })
      : null;
  const followUpQueueDispatchInFlight = queueDispatchInFlightRef.current;
  const activeQueuedFollowUpPendingDispatch =
    activeThreadId !== null &&
    queuedFollowUpPendingDispatchByThreadId[activeThreadId] !== undefined;
  const followUpQueueCanStartTurn = canStartQueuedFollowUpTurn({
    queueLength: activeFollowUpQueue.length,
    firstItemBlocked: firstActiveFollowUpQueueItem?.blockedReason != null,
    isWorking: followUpQueueVisibleWorking,
    isConnecting: isComposerConnecting,
    isEnvironmentUnavailable: activeEnvironmentUnavailable,
    isDispatchInFlight: followUpQueueDispatchInFlight || activeQueuedFollowUpPendingDispatch,
  });
  const canRetryAutomaticSteerItem = useCallback(
    (item: FollowUpQueueItem): boolean => {
      if (
        !item.automaticSteerRetry?.dispatchFailed ||
        !activeThread ||
        item.environmentId !== activeThread.environmentId ||
        item.threadId !== activeThread.id ||
        item.dispatchState === "claimed" ||
        queueEditingItemId ||
        sendInFlightRef.current ||
        queueDispatchInFlightRef.current ||
        activeQueuedFollowUpPendingDispatch ||
        isComposerConnecting ||
        activeEnvironmentUnavailable ||
        resolveAutomaticSteerRetryBlocker({ item, thread: activeThread, phase: followUpQueuePhase })
      ) {
        return false;
      }
      return followUpQueuePhase === "running"
        ? activeThread.session?.status === "running" && activeProviderLiveSteerAvailable
        : !followUpQueueVisibleWorking;
    },
    [
      activeThread,
      queueEditingItemId,
      activeQueuedFollowUpPendingDispatch,
      isComposerConnecting,
      activeEnvironmentUnavailable,
      followUpQueuePhase,
      activeProviderLiveSteerAvailable,
      followUpQueueVisibleWorking,
      queueDispatchInFlightRef,
      sendInFlightRef,
    ],
  );
  const followUpQueueViewItems = useMemo<readonly FollowUpQueueViewItem[]>(() => {
    // This mutable gate deliberately avoids broadcasting every dispatch to
    // all panes; its local revision refreshes row affordances when it changes.
    void dispatchGateRevision;
    return activeFollowUpQueue.map((item) => ({
      id: item.id,
      preview: uiPresentation.previewQueuedFollowUpText(item.promptText),
      promptText: item.promptText,
      images: item.images,
      files: item.files,
      environmentId: item.environmentId,
      canEdit:
        item.dispatchState !== "claimed" &&
        !queueEditingItemId &&
        !sendInFlightRef.current &&
        !queueDispatchInFlightRef.current,
      canDispatch:
        item.dispatchState !== "claimed" &&
        !queueEditingItemId &&
        (followUpQueuePhase !== "running" ||
          !activeProviderLiveSteerAvailable ||
          canSteerMuseToThread(item, activeThread?.session ?? null, activeThread)),
      canRetryDelivery: canRetryAutomaticSteerItem(item),
      queuedAt: item.queuedAt,
      expanded: item.expanded,
      canExpand:
        uiPresentation.canExpandQueuedFollowUpText(item.promptText) ||
        item.images.length > 0 ||
        item.files.length > 0,
      blockedReason: serverFollowUpItemById.has(item.id)
        ? item.blockedReason
        : formatQueuedFollowUpFeedback(item.blockedReason, item.blockedFeedback, uiLocale),
      blockedTone: serverFollowUpItemById.has(item.id)
        ? serverFollowUpBlockedTone(serverFollowUpItemById.get(item.id)?.blockedCode ?? null)
        : queuedFollowUpFeedbackTone(item.blockedReason, item.blockedFeedback),
      automaticSteerRetry: item.automaticSteerRetry === undefined ? null : item.automaticSteerRetry,
    }));
  }, [
    activeFollowUpQueue,
    activeThread,
    activeProviderLiveSteerAvailable,
    followUpQueuePhase,
    serverFollowUpItemById,
    queueEditingItemId,
    canRetryAutomaticSteerItem,
    dispatchGateRevision,
    queueDispatchInFlightRef,
    sendInFlightRef,
    uiPresentation,
    uiLocale,
  ]);
  const steeringProvider = activeThread?.session?.provider;
  const steeringFollowUpViewItems = useMemo<readonly SteeringFollowUpViewItem[]>(
    () =>
      Object.values(pendingSteerDispatchByMessageId)
        .filter((pending) => activeThreadId !== null && pending.threadId === activeThreadId)
        .toSorted((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt))
        .map((pending) => ({
          id: pending.messageId,
          preview: uiPresentation.previewQueuedFollowUpText(pending.snapshot.promptText),
          promptText: pending.snapshot.promptText,
          dispatchedAt: pending.dispatchedAt,
          files: pending.snapshot.files,
          environmentId: pending.environmentId,
          deliveryStatus: deriveSteeringDeliveryStatus({
            provider: pending.snapshot.provider === "muse" ? "muse" : steeringProvider,
            activities: threadActivities,
            pendingMessageId: pending.messageId,
            pendingIntentSequence: pending.intentSequence,
            dispatchedAt: pending.dispatchedAt,
            previousStatus: pending.deliveryStatus,
            requiresIntentSequence: pending.requiresIntentSequence,
            // Provisional/unknown turns cannot attribute current or child
            // compaction to this steer. This reversible overlay is deliberately
            // not retained by the cross-thread receipt-cache effect above.
            contextCompactionActive:
              activeThread !== undefined &&
              pending.turnId !== null &&
              threadHasActiveContextCompaction(activeThread, pending.turnId),
          }),
        })),
    [
      activeThreadId,
      activeThread,
      pendingSteerDispatchByMessageId,
      threadActivities,
      steeringProvider,
      uiPresentation,
    ],
  );
  const canActivateRunningFollowUpQueueAction = canDispatchRunningQueuedFollowUp({
    phase: followUpQueuePhase,
    sessionRunning: activeThread?.session?.status === "running",
    firstItemBlocked: Boolean(
      firstActiveFollowUpQueueItem?.automaticSteerRetry &&
      firstActiveFollowUpQueueItem.blockedReason !== null,
    ),
    automaticSteerRetryBlocked: firstActiveAutomaticSteerRetryBlocker !== null,
    isConnecting: isComposerConnecting,
    isEnvironmentUnavailable: activeEnvironmentUnavailable,
    isDispatchInFlight:
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current ||
      Boolean(activeQueuedFollowUpPendingDispatch),
  });
  const canSteerFollowUpQueue =
    canActivateRunningFollowUpQueueAction && activeProviderLiveSteerAvailable;
  const activeSteeringFollowUpInFlight = steeringFollowUpViewItems.length > 0;
  const followUpQueueActionLabel = uiPresentation.queuedFollowUpActionLabel({
    phase: followUpQueuePhase,
    liveSteerSupported: activeProviderLiveSteerAvailable,
  });
  const followUpQueueActionTitle = uiPresentation.queuedFollowUpActionTitle({
    phase: followUpQueuePhase,
    liveSteerSupported: activeProviderLiveSteerAvailable,
  });
  useEffect(() => {
    // A Desk tab can remount while its previous submission is awaiting an ACK.
    // Only that submission's finally/ack path may release the shared lock.
    if (sharedChatRuntime) return;
    if (activeFollowUpQueue.length > 0 && followUpQueueUiIdle && sendInFlightRef.current) {
      setSendInFlight(false);
    }
  }, [
    activeFollowUpQueue.length,
    followUpQueueUiIdle,
    setSendInFlight,
    sharedChatRuntime,
    sendInFlightRef,
  ]);
  useEffect(() => {
    // Desktop debug snapshots are persisted. Even titles, queue labels and
    // the current DOM can contain native chat text. Skip the whole snapshot.
    if (
      !desktopDebugEnabled ||
      threadRevertProvider === "axiom" ||
      selectedProvider === "axiom" ||
      activeProviderStatus?.driver === "axiom" ||
      (activeProviderInstanceId && !activeProviderStatus) ||
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.nativeInstanceId
    ) {
      return;
    }
    const bridge = window.desktopBridge;
    if (!bridge?.publishDebugSnapshot) {
      return;
    }

    const nowMs = performance.now();
    const msSinceLastPublish = nowMs - lastDesktopDebugSnapshotPublishedAtMsRef.current;
    if (
      lastDesktopDebugSnapshotPublishedAtMsRef.current > 0 &&
      msSinceLastPublish < DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS
    ) {
      if (desktopDebugSnapshotThrottleTimeoutRef.current === null) {
        desktopDebugSnapshotThrottleTimeoutRef.current = window.setTimeout(
          () => {
            desktopDebugSnapshotThrottleTimeoutRef.current = null;
            setDesktopDebugRevision((revision) => revision + 1);
          },
          Math.max(0, DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS - msSinceLastPublish),
        );
      }
      return;
    }

    if (desktopDebugSnapshotThrottleTimeoutRef.current !== null) {
      window.clearTimeout(desktopDebugSnapshotThrottleTimeoutRef.current);
      desktopDebugSnapshotThrottleTimeoutRef.current = null;
    }
    lastDesktopDebugSnapshotPublishedAtMsRef.current = nowMs;

    const snapshotBuildStartedAt = performance.now();
    const capturedAtMs = Date.now();
    const capturedAt = new Date(capturedAtMs).toISOString();
    const localApi = readLocalApi();
    const wsConnectionDiagnostics = getWsConnectionDiagnostics();
    const usageDetailDiagnostics = uiPresentation.getUsageStatsDetailDiagnostics();
    const composerDebugState = readComposerHandle(composerRef)?.readDebugState() ?? null;
    const firstItem = firstActiveFollowUpQueueItem;
    const activePendingSteerInterruptRecovery =
      activeThreadId !== null
        ? (pendingSteerInterruptRecoveryByThreadIdRef.current[activeThreadId] ?? null)
        : null;
    const activeManualStopBarrier =
      activeThreadId !== null
        ? (manualStopBarrierByThreadIdRef.current[activeThreadId] ?? null)
        : null;
    const queueBlockers: string[] = [];
    if (activeFollowUpQueue.length === 0) {
      queueBlockers.push("queue-empty");
    }
    if (firstItem?.blockedReason) {
      queueBlockers.push("first-item-blocked");
    }
    if (firstActiveAutomaticSteerRetryBlocker !== null) {
      queueBlockers.push(firstActiveAutomaticSteerRetryBlocker);
    }
    if (activePendingSteerInterruptRecovery !== null) {
      queueBlockers.push("pending-steer-interrupt-recovery");
    }
    if (activeManualStopBarrier !== null) {
      queueBlockers.push("manual-stop-barrier");
    }
    if (followUpQueueVisibleWorking) {
      queueBlockers.push("thread-visible-working");
    }
    if (isProviderConnecting) {
      queueBlockers.push("provider-connecting");
    }
    if (activeEnvironmentUnavailable) {
      queueBlockers.push("environment-unavailable");
    }
    if (followUpQueueDispatchInFlight) {
      queueBlockers.push("queue-dispatch-in-flight");
    }
    if (activeQueuedFollowUpPendingDispatch) {
      queueBlockers.push("queued-turn-start-awaiting-thread-update");
    }

    const recentMessages = activeThread?.messages.slice(-DEBUG_RECENT_MESSAGE_LIMIT) ?? [];
    const recentActivities = activeThread?.activities.slice(-DEBUG_RECENT_ACTIVITY_LIMIT) ?? [];
    const runtimeActivities =
      activeThread?.activities.filter(
        (activity) => activity.kind === "runtime.warning" || activity.kind === "runtime.error",
      ) ?? [];
    const queueEntries = Object.entries(followUpQueueByThreadIdRef.current);
    const orphanQueueEntries = queueEntries.filter(
      ([queuedThreadId, items]) =>
        queuedThreadId !== activeThreadId &&
        !knownThreadIds.has(queuedThreadId) &&
        items.length > 0,
    );
    const staleCompletedActiveTurn =
      activeThread?.session?.status === "running" &&
      activeThread.session.activeTurnId != null &&
      activeLatestTurn?.turnId === activeThread.session.activeTurnId &&
      activeLatestTurn.state === "completed" &&
      activeLatestTurn.completedAt != null;
    const latestTurnId = activeLatestTurn?.turnId ?? null;
    const latestTurnCompletedAt = activeLatestTurn?.completedAt ?? null;
    const activitiesAfterLatestTurnCompleted =
      activeThread && latestTurnId !== null && latestTurnCompletedAt !== null
        ? activeThread.activities.filter(
            (activity) =>
              activity.turnId === latestTurnId && activity.createdAt > latestTurnCompletedAt,
          )
        : [];
    const latestActivityAfterLatestTurnCompleted =
      activitiesAfterLatestTurnCompleted.at(-1) ?? null;
    const queuedThreadIds = new Set(
      queueEntries
        .filter(([, items]) => items.length > 0)
        .map(([queuedThreadId]) => queuedThreadId),
    );
    const debugStoreState = useStore.getState();
    const allProjects = selectProjectsForEnvironment(debugStoreState, environmentId);
    const allThreads = selectThreadsForEnvironment(debugStoreState, environmentId);
    const lifecycleByThreadId = new Map(
      allThreads.map(
        (thread) => [thread.id, summarizeDebugThreadLifecycle(thread, capturedAtMs)] as const,
      ),
    );
    const activeLifecycleSummary = activeThread
      ? (lifecycleByThreadId.get(activeThread.id) ?? null)
      : null;
    const activeThreadPerformance =
      activeThread == null
        ? null
        : summarizeDebugThreadPerformance(activeThread, capturedAtMs, settings);
    const activeWaitReasons = deriveDebugWaitReasons({
      lifecycle: activeLifecycleSummary,
      performance: activeThreadPerformance,
      activeQueueLength: activeFollowUpQueue.length,
      activeSteeringFollowUpCount: steeringFollowUpViewItems.length,
      followUpQueueVisibleWorking,
      followUpQueueDispatchInFlight,
      activeTurnInProgress: isWorking || !latestTurnSettled,
    });
    const activeProviderContinuation = activeLifecycleSummary?.providerContinuation ?? null;
    const lifecycleSummaries = Array.from(lifecycleByThreadId.values());
    const lifecycleRedFlagCounts = countBy(
      lifecycleSummaries.flatMap((thread) => thread.redFlags),
      (redFlag) => redFlag,
    );
    const maxThreadMessageCount = allThreads.reduce(
      (max, thread) => Math.max(max, thread.messages.length),
      0,
    );
    const maxThreadActivityCount = allThreads.reduce(
      (max, thread) => Math.max(max, thread.activities.length),
      0,
    );
    const interestingLifecycleThreads = lifecycleSummaries
      .filter(
        (thread) =>
          thread.id === activeThreadId ||
          queuedThreadIds.has(thread.id) ||
          thread.redFlags.length > 0 ||
          thread.isSessionRunning ||
          thread.isLatestTurnRunning ||
          thread.hasUnsettledLatestTurn ||
          thread.streamingMessageCount > 0 ||
          thread.session?.status === "error",
      )
      .slice(0, DEBUG_INTERESTING_THREAD_LIMIT);
    const notablePerformanceThreads = allThreads
      .filter((thread) => {
        const lifecycle = lifecycleByThreadId.get(thread.id);
        return (
          thread.id === activeThreadId ||
          queuedThreadIds.has(thread.id) ||
          thread.session?.status === "running" ||
          thread.session?.status === "error" ||
          thread.error !== null ||
          thread.latestTurn?.state === "running" ||
          (lifecycle?.redFlags.length ?? 0) > 0
        );
      })
      .slice(0, DEBUG_INTERESTING_THREAD_LIMIT)
      .map((thread) =>
        summarizeDebugNotableThread({
          thread,
          lifecycle: lifecycleByThreadId.get(thread.id) ?? null,
          nowMs: capturedAtMs,
        }),
      );
    const lifecycleQueueRedFlags = [
      activeFollowUpQueue.length > 0 && followUpQueueUiIdle && !followUpQueueCanStartTurn
        ? "queue-has-items-but-cannot-start-while-idle"
        : null,
      activeLifecycleSummary?.phase === "running" && !isWorking
        ? "ui-idle-while-session-running"
        : null,
      activeLifecycleSummary !== null &&
      activeLifecycleSummary.streamingMessageCount > 0 &&
      followUpQueueUiIdle
        ? "queue-sees-idle-while-message-streaming"
        : null,
    ].filter((value): value is string => value !== null);
    const currentTimelineListState = legendListRef.current?.getState?.() ?? null;
    const timelineScrollDebug: TimelineScrollDebugSnapshot = {
      state: {
        isAtEnd: isAtEndRef.current,
        userScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
        autoFollowTail: timelineAutoFollowTail,
        showScrollToBottom,
        stickToEndRevision: stickTimelineToEndRevision,
      },
      currentListMetrics: summarizeTimelineScrollMetrics({
        state: currentTimelineListState,
        rowCount: timelineEntries.length,
        autoFollowTail: timelineAutoFollowTail,
        stickToEndRevision: stickTimelineToEndRevision,
        nowMs: capturedAtMs,
      }),
      latest: timelineScrollDebugEventsRef.current.at(-1) ?? null,
      recent: timelineScrollDebugEventsRef.current,
    };

    const snapshot: DesktopRendererDebugSnapshot = {
      debugSnapshotVersion: DEBUG_SNAPSHOT_VERSION,
      source: "ChatView",
      capturedAt,
      visualizations: readInlineVisualizationPoolDiagnostics(),
      debugPublisher: {
        heartbeatIntervalMs: DEBUG_RENDERER_HEARTBEAT_INTERVAL_MS,
        minSnapshotIntervalMs: DEBUG_RENDERER_SNAPSHOT_MIN_INTERVAL_MS,
        revision: desktopDebugRevision,
      },
      diagnostics: {
        location: {
          pathname: window.location.pathname,
          search: window.location.search,
          hash: window.location.hash,
        },
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        online: navigator.onLine,
        localApi: {
          available: localApi !== undefined,
          traceDiagnosticsAvailable: typeof localApi?.server.getTraceDiagnostics === "function",
          processDiagnosticsAvailable: typeof localApi?.server.getProcessDiagnostics === "function",
          resourceHistoryAvailable:
            typeof localApi?.server.getProcessResourceHistory === "function",
        },
      },
      connection: {
        ...wsConnectionDiagnostics,
        connected: wsConnectionDiagnostics.phase === "connected",
      },
      usage: {
        detail: usageDetailDiagnostics,
      },
      // Dictation diagnostics are deliberately content-free. The source module
      // exposes only bounded lifecycle metadata: never audio, transcripts, SDP,
      // credentials, provider response bodies, or raw errors.
      dictation: getDictationDiagnosticSnapshot(),
      timelineScroll: timelineScrollDebug,
      composer: composerDebugState,
      performance: {
        rendererSnapshotBuildDurationMs: null,
        capturedAtEpochMs: capturedAtMs,
        activeThread: activeThreadPerformance,
        notableThreads: notablePerformanceThreads,
        storePressure: {
          threadCount: allThreads.length,
          maxThreadMessageCount,
          maxThreadActivityCount,
          threadsAtMessageLimit: allThreads.filter(
            (thread) => thread.messages.length >= DEBUG_THREAD_DETAIL_MESSAGE_LIMIT,
          ).length,
          threadsAtActivityLimit: allThreads.filter(
            (thread) => thread.activities.length >= DEBUG_THREAD_DETAIL_ACTIVITY_LIMIT,
          ).length,
          lifecycleRedFlagCounts,
        },
      },
      store: {
        projectCount: allProjects.length,
        threadCount: allThreads.length,
        activeThreadCount: allThreads.filter((thread) => thread.archivedAt === null).length,
        archivedThreadCount: allThreads.filter((thread) => thread.archivedAt !== null).length,
        threadsWithSessions: allThreads.filter((thread) => thread.session !== null).length,
        runningThreadIds: allThreads
          .filter((thread) => thread.session?.status === "running")
          .map((thread) => thread.id),
        errorThreadIds: allThreads
          .filter((thread) => thread.session?.status === "error" || thread.error !== null)
          .map((thread) => thread.id),
        messageRoleCounts: activeThread
          ? countBy(activeThread.messages, (message) => message.role)
          : {},
        activityKindCounts: activeThread
          ? countBy(activeThread.activities, (activity) => activity.kind)
          : {},
      },
      route: {
        routeKind,
        environmentId,
        routeThreadId: threadId,
        activeThreadId,
        isServerThread,
        isLocalDraftThread,
      },
      project: activeProject
        ? {
            id: activeProject.id,
            name: activeProject.name,
            cwd: activeProject.cwd,
          }
        : null,
      thread: activeThread
        ? {
            id: activeThread.id,
            title: activeThread.title,
            projectId: activeThread.projectId,
            worktreePath: activeThread.worktreePath,
            modelSelection: activeThread.modelSelection,
            runtimeMode: activeThread.runtimeMode,
            interactionMode: activeThread.interactionMode,
            error: activeThread.error ?? null,
            messageCount: activeThread.messages.length,
            activityCount: activeThread.activities.length,
            session: activeThread.session,
            latestTurn: activeLatestTurn,
            latestTurnSettled,
            consistency: {
              staleCompletedActiveTurn,
              sessionActiveTurnMatchesLatestTurn:
                activeThread.session?.activeTurnId != null &&
                activeLatestTurn?.turnId === activeThread.session.activeTurnId,
              latestTurnCompletedButSessionRunning:
                activeLatestTurn?.completedAt != null && activeThread.session?.status === "running",
              messageAfterLatestTurnCompletedCount:
                activeLifecycleSummary?.messageAfterLatestTurnCompletedCount ?? 0,
              latestMessageAfterLatestTurnCompleted:
                activeLifecycleSummary?.latestMessageAfterLatestTurnCompleted ?? null,
              activityAfterLatestTurnCompletedCount: activitiesAfterLatestTurnCompleted.length,
              latestActivityAfterLatestTurnCompleted:
                latestActivityAfterLatestTurnCompleted !== null
                  ? summarizeDebugActivity(latestActivityAfterLatestTurnCompleted)
                  : null,
              providerContinuation: activeProviderContinuation,
            },
            recentMessages: recentMessages.map(summarizeDebugMessage),
            recentActivities: recentActivities.map(summarizeDebugActivity),
            recentRuntimeEvents: runtimeActivities
              .slice(-DEBUG_RECENT_RUNTIME_EVENT_LIMIT)
              .map(summarizeDebugActivity),
            turnDiffSummaries: activeThread.turnDiffSummaries
              .slice(-10)
              .map(summarizeDebugTurnDiff),
          }
        : null,
      lifecycle: {
        active: activeLifecycleSummary,
        waitReasons: activeWaitReasons,
        counts: {
          sessionsRunning: lifecycleSummaries.filter((thread) => thread.isSessionRunning).length,
          sessionsWithActiveTurn: lifecycleSummaries.filter(
            (thread) => thread.activeTurnId !== null,
          ).length,
          latestTurnsRunning: lifecycleSummaries.filter((thread) => thread.isLatestTurnRunning)
            .length,
          unsettledLatestTurns: lifecycleSummaries.filter((thread) => thread.hasUnsettledLatestTurn)
            .length,
          threadsWithStreamingMessages: lifecycleSummaries.filter(
            (thread) => thread.streamingMessageCount > 0,
          ).length,
          streamingMessages: lifecycleSummaries.reduce(
            (total, thread) => total + thread.streamingMessageCount,
            0,
          ),
          staleCompletedActiveTurns: lifecycleSummaries.filter(
            (thread) => thread.staleCompletedActiveTurn,
          ).length,
          latestCompletedButSessionRunning: lifecycleSummaries.filter(
            (thread) => thread.latestTurnCompletedButSessionRunning,
          ).length,
          latestRunningButSessionNotRunning: lifecycleSummaries.filter(
            (thread) => thread.latestTurnRunningButSessionNotRunning,
          ).length,
          providerContinuationAfterLatestTurnCompleted: lifecycleSummaries.filter(
            (thread) => (thread.providerContinuation?.afterLatestTurnCompletedCount ?? 0) > 0,
          ).length,
          providerContinuationAfterEarliestCompletionSignal: lifecycleSummaries.filter(
            (thread) => (thread.providerContinuation?.afterEarliestCompletionSignalCount ?? 0) > 0,
          ).length,
          tokenUsageAfterCompletionSignal: lifecycleSummaries.filter(
            (thread) =>
              (thread.providerContinuation?.tokenUsageAfterEarliestCompletionSignalCount ?? 0) > 0,
          ).length,
          redFlagThreads: lifecycleSummaries.filter((thread) => thread.redFlags.length > 0).length,
        },
        interestingThreadLimit: DEBUG_INTERESTING_THREAD_LIMIT,
        interestingThreads: interestingLifecycleThreads,
        queueCoupling: {
          activeThreadId,
          activeQueueTurnId,
          activeQueueLength: activeFollowUpQueue.length,
          activeSteeringFollowUpCount: steeringFollowUpViewItems.length,
          activeSteeringFollowUpInFlight,
          queueBlockers,
          firstActiveAutomaticSteerRetryBlocker,
          activePendingSteerInterruptRecovery:
            activePendingSteerInterruptRecovery === null
              ? null
              : {
                  threadId: activePendingSteerInterruptRecovery.threadId,
                  interruptedTurnId: activePendingSteerInterruptRecovery.interruptedTurnId,
                  pendingMessageCount: activePendingSteerInterruptRecovery.pendingMessageIds.length,
                  requestedAt: activePendingSteerInterruptRecovery.requestedAt,
                },
          activeManualStopBarrier,
          followUpQueuePhase,
          followUpQueueUiIdle,
          followUpQueueVisibleWorking,
          followUpQueueCanStartTurn,
          followUpQueueDispatchInFlight,
          canSteerFollowUpQueue,
          canActivateRunningFollowUpQueueAction,
          followUpQueueActionLabel,
          waitReasons: activeWaitReasons,
          activeProviderLiveSteerSupported,
          activeProviderLiveSteerAvailable,
          uiWorking: isWorking,
          activeTurnInProgress: isWorking || !latestTurnSettled,
          isComposerConnecting,
          isProviderConnecting,
          isRevertingCheckpoint,
          activeEnvironmentUnavailable,
          redFlags: lifecycleQueueRedFlags,
        },
        localDispatch: {
          isSendBusy,
          sendInFlightRef: sendInFlightRef.current,
          queueDispatchInFlightRef: queueDispatchInFlightRef.current,
          dispatchGateRevision,
          desktopDebugRevision,
          serverAcknowledgedLocalDispatch,
          localDispatchStartedAt,
          activePendingApprovalRequestId: activePendingApproval?.requestId ?? null,
          activePendingUserInputRequestId: activePendingUserInput?.requestId ?? null,
        },
      },
      provider: {
        selectedProvider,
        activeProviderInstanceId,
        activeProviderLiveSteerSupported,
        activeProviderLiveSteerAvailable,
        fleet: summarizeProviderDebugFleet(providerStatuses),
        activeProviderStatus: activeProviderStatus
          ? {
              instanceId: activeProviderStatus.instanceId,
              driver: activeProviderStatus.driver,
              displayName: activeProviderStatus.displayName ?? null,
              enabled: activeProviderStatus.enabled,
              installed: activeProviderStatus.installed,
              status: activeProviderStatus.status,
              availability: activeProviderStatus.availability ?? "available",
              unavailableReason: activeProviderStatus.unavailableReason ?? null,
              message: activeProviderStatus.message ?? null,
              checkedAt: activeProviderStatus.checkedAt,
              runtimeCapabilities: activeProviderStatus.runtimeCapabilities ?? null,
            }
          : null,
      },
      queue: {
        activeThreadId,
        length: activeFollowUpQueue.length,
        steeringLength: steeringFollowUpViewItems.length,
        firstItemId: firstItem?.id ?? null,
        firstItemBlockedReason: firstItem?.blockedReason ?? null,
        canStartTurn: followUpQueueCanStartTurn,
        blockers: queueBlockers,
        orphanQueues: Object.fromEntries(
          orphanQueueEntries.map(([queuedThreadId, items]) => [
            queuedThreadId,
            {
              length: items.length,
              itemIds: items.map((item) => item.id),
              promptPreviews: items.map((item) =>
                uiPresentation.previewQueuedFollowUpText(item.promptText).slice(0, 240),
              ),
            },
          ]),
        ),
        allQueues: Object.fromEntries(
          Object.entries(followUpQueueByThreadIdRef.current).map(([queuedThreadId, items]) => [
            queuedThreadId,
            {
              length: items.length,
              firstItemId: items[0]?.id ?? null,
              blockedReasons: items.map((item) => item.blockedReason),
              items: items.map((item, index) => ({
                index,
                id: item.id,
                environmentId: item.environmentId,
                threadId: item.threadId,
                queuedAt: item.queuedAt,
                blockedReason: item.blockedReason,
                promptLength: item.promptText.length,
                promptPreview: uiPresentation
                  .previewQueuedFollowUpText(item.promptText)
                  .slice(0, 240),
                imageCount: item.images.length,
                provider: item.provider,
                model: item.model,
                automaticSteerRetry: item.automaticSteerRetry ?? null,
              })),
            },
          ]),
        ),
        steering: {
          length: Object.keys(pendingSteerDispatchByMessageId).length,
          activeThreadLength: steeringFollowUpViewItems.length,
          interruptRecoveries: Object.fromEntries(
            Object.entries(pendingSteerInterruptRecoveryByThreadIdRef.current).map(
              ([recoveryThreadId, recovery]) => [
                recoveryThreadId,
                {
                  environmentId: recovery.environmentId,
                  threadId: recovery.threadId,
                  interruptedTurnId: recovery.interruptedTurnId,
                  pendingMessageIds: recovery.pendingMessageIds,
                  pendingMessageCount: recovery.pendingMessageIds.length,
                  requestedAt: recovery.requestedAt,
                },
              ],
            ),
          ),
          items: Object.values(pendingSteerDispatchByMessageId)
            .toSorted((left, right) => left.dispatchedAt.localeCompare(right.dispatchedAt))
            .map((pending) => ({
              environmentId: pending.environmentId,
              threadId: pending.threadId,
              messageId: pending.messageId,
              turnId: pending.turnId,
              dispatchedAt: pending.dispatchedAt,
              promptLength: pending.snapshot.promptText.length,
              promptPreview: uiPresentation
                .previewQueuedFollowUpText(pending.snapshot.promptText)
                .slice(0, 240),
              imageCount: pending.snapshot.images.length,
              provider: pending.snapshot.provider,
              model: pending.snapshot.model,
            })),
        },
        manualStopBarriers: manualStopBarrierByThreadIdRef.current,
        dispatchDebug: followUpQueueDebugRef.current,
        items: activeFollowUpQueue.map((item, index) => ({
          index,
          id: item.id,
          environmentId: item.environmentId,
          threadId: item.threadId,
          queuedAt: item.queuedAt,
          blockedReason: item.blockedReason,
          expanded: item.expanded,
          promptLength: item.promptText.length,
          promptPreview: uiPresentation.previewQueuedFollowUpText(item.promptText).slice(0, 240),
          imageCount: item.images.length,
          provider: item.provider,
          model: item.model,
          modelSelection: item.modelSelection,
          runtimeMode: item.runtimeMode,
          interactionMode: item.interactionMode,
          automaticSteerRetry: item.automaticSteerRetry ?? null,
        })),
      },
      gates: {
        phase,
        followUpQueuePhase,
        followUpQueueUiIdle,
        followUpQueueVisibleWorking,
        followUpQueueCanStartTurn,
        followUpQueueDispatchInFlight,
        canSteerFollowUpQueue,
        canActivateRunningFollowUpQueueAction,
        firstActiveAutomaticSteerRetryBlocker,
        followUpQueueActionLabel,
        waitReasons: activeWaitReasons,
        isWorking,
        isSendBusy,
        hasEnvironmentApi: readEnvironmentApi(environmentId) !== null,
        hasDispatchFollowUpTurnStart: dispatchFollowUpTurnStartRef.current !== null,
        sendInFlightRef: sendInFlightRef.current,
        queueDispatchInFlightRef: queueDispatchInFlightRef.current,
        queuedFollowUpPendingDispatchByThreadId,
        pendingSteerDispatchByMessageId,
        dispatchGateRevision,
        desktopDebugRevision,
        isComposerConnecting,
        isProviderConnecting,
        // These are rendered control observations, never opening identity or
        // permission to retry a provider submission. Keep private owner/token
        // material out of both the full and compact debug snapshots.
        connectingStopAvailable: hasConnectingStop,
        recoveryStopAvailable: hasRecoveryStop,
        backgroundStopAvailable: hasBackgroundStop,
        preparationStopAvailable: preparationOwner !== null,
        preparationStopAccepted: acceptedPreparationStop,
        stopRequestPending: pendingStopRequest,
        stopInFlight,
        stopControlBlocker: activeEnvironmentUnavailable
          ? "environment-unavailable"
          : pendingStopRequest
            ? "request-pending"
            : acceptedPreparationStop
              ? "stop-intent-accepted"
              : null,
        isRevertingCheckpoint,
        activeEnvironmentUnavailable,
        serverAcknowledgedLocalDispatch,
        localDispatchStartedAt,
        activeQueueTurnId,
        activePendingApprovalRequestId: activePendingApproval?.requestId ?? null,
        activePendingUserInputRequestId: activePendingUserInput?.requestId ?? null,
      },
    };

    (
      snapshot.performance as {
        rendererSnapshotBuildDurationMs: number;
      }
    ).rendererSnapshotBuildDurationMs = roundDebugMs(performance.now() - snapshotBuildStartedAt);

    void bridge.publishDebugSnapshot(snapshot).catch(() => undefined);
  }, [
    activeEnvironmentUnavailable,
    activeFollowUpQueue,
    activeLatestTurn,
    activePendingApproval?.requestId,
    activePendingUserInput?.requestId,
    activeProject,
    activeProviderInstanceId,
    activeProviderLiveSteerAvailable,
    activeProviderLiveSteerSupported,
    activeProviderStatus,
    activeQueueTurnId,
    activeThread,
    activeThreadId,
    activeQueuedFollowUpPendingDispatch,
    activeSteeringFollowUpInFlight,
    canActivateRunningFollowUpQueueAction,
    canSteerFollowUpQueue,
    composerRef,
    desktopDebugEnabled,
    desktopDebugRevision,
    dispatchGateRevision,
    environmentId,
    firstActiveAutomaticSteerRetryBlocker,
    firstActiveFollowUpQueueItem,
    followUpQueueActionLabel,
    followUpQueueCanStartTurn,
    followUpQueueDispatchInFlight,
    followUpQueuePhase,
    followUpQueueUiIdle,
    followUpQueueVisibleWorking,
    hasConnectingStop,
    hasRecoveryStop,
    hasBackgroundStop,
    preparationOwner,
    acceptedPreparationStop,
    pendingStopRequest,
    isComposerConnecting,
    isProviderConnecting,
    isLocalDraftThread,
    isRevertingCheckpoint,
    isSendBusy,
    isServerThread,
    isWorking,
    knownThreadIds,
    latestTurnSettled,
    localDispatchStartedAt,
    phase,
    pendingSteerDispatchByMessageId,
    providerStatuses,
    queuedFollowUpPendingDispatchByThreadId,
    routeKind,
    selectedProvider,
    settings,
    serverAcknowledgedLocalDispatch,
    showScrollToBottom,
    steeringFollowUpViewItems,
    threadId,
    timelineAutoFollowTail,
    timelineEntries.length,
    stickTimelineToEndRevision,
    stopInFlight,
    manualStopBarrierByThreadIdRef,
    pendingSteerInterruptRecoveryByThreadIdRef,
    followUpQueueByThreadIdRef,
    queueDispatchInFlightRef,
    sendInFlightRef,
  ]);
  const activeProjectCwd = activeProject?.cwd ?? null;
  const activeThreadWorktreePath =
    activeThread?.projectId === null ? null : (activeThread?.worktreePath ?? null);
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;

  const setThreadError = useCallback(
    (
      targetThreadId: ThreadId | null,
      error: string | null,
      targetThreadRef: ScopedThreadRef = routeThreadRef,
    ) => {
      if (!targetThreadId) return;
      const nextError = sanitizeThreadErrorMessage(error);
      const isCurrentServerThread = shouldWriteThreadErrorToCurrentServerThread({
        serverThread,
        routeThreadRef: targetThreadRef,
        targetThreadId,
      });
      if (isCurrentServerThread) {
        // The route-owned environment is part of thread identity. An RPC can
        // settle after the user navigates to another environment, so writing
        // through the store's mutable active-environment pointer could clear or
        // replace an unrelated thread that happens to reuse this ThreadId.
        setStoreThreadError(targetThreadRef, nextError);
        return;
      }
      const localDraftErrorKey = draftId ?? targetThreadId;
      setLocalDraftErrorsByDraftId((existing) => {
        if ((existing[localDraftErrorKey] ?? null) === nextError) {
          return existing;
        }
        return {
          ...existing,
          [localDraftErrorKey]: nextError,
        };
      });
    },
    [draftId, routeThreadRef, serverThread, setStoreThreadError],
  );

  const focusComposer = useCallback(() => {
    if (!currentPaneRef.current.active || !currentPaneRef.current.visible) return;
    readComposerHandle(composerRef)?.focusAtEnd();
  }, [composerRef]);
  const scheduleComposerFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  }, [focusComposer]);

  const claudeResponseLimitFailure = captureClaudeResponseLimitFailure(
    isServerThread ? activeThread : undefined,
    composerActiveProvider ?? activeThread?.modelSelection.instanceId ?? null,
  );
  const canPrepareShorterResponse =
    claudeResponseLimitFailure !== null &&
    selectedProvider === "claudeAgent" &&
    activeProviderStatus?.driver === "claudeAgent" &&
    activeProviderStatus.enabled &&
    pane.active &&
    pane.visible &&
    !isWorking &&
    !activeEnvironmentUnavailable &&
    (environmentId === primaryEnvironmentId
      ? quotaConnectionStatus.phase === "connected"
      : savedRuntime?.connectionState === "connected") &&
    composerDraftEmpty &&
    activeFollowUpQueue.length === 0 &&
    activePendingApproval === null &&
    activePendingUserInput === null;
  const prepareShorterResponse = () => {
    // No awaits or provider I/O belong here. Bind the click to its rendered
    // failure, then re-read every mutable owner/content gate synchronously.
    // The ordinary Send gesture retains all existing provider validation and
    // paid-inference authority after the user has reviewed this editable text.
    if (
      !canPrepareShorterResponse ||
      !claudeResponseLimitFailure ||
      !chatViewMountedRef.current ||
      currentRouteThreadKeyRef.current !== routeThreadKey ||
      !currentPaneRef.current.active ||
      !currentPaneRef.current.visible ||
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current ||
      !getWorkspaceServerConfig(environmentId)?.providers.some(
        (provider) =>
          provider.instanceId === claudeResponseLimitFailure.instanceId &&
          provider.driver === "claudeAgent" &&
          provider.enabled,
      ) ||
      (followUpQueueByThreadIdRef.current[threadId] ?? []).some(
        (item) => item.environmentId === environmentId,
      ) ||
      (environmentId === primaryEnvironmentId
        ? getWsConnectionStatus().phase !== "connected"
        : getSavedEnvironmentRuntimeState(environmentId)?.connectionState !== "connected")
    ) {
      return;
    }
    const currentThread = selectThreadByRef(useStore.getState(), routeThreadRef);
    const draftStore = useComposerDraftStore.getState();
    const draft = draftStore.getComposerDraft(composerDraftTarget);
    const sendContext = readComposerHandle(composerRef)?.getSendContext();
    if (
      !currentThread ||
      derivePendingApprovals(currentThread.activities).length !== 0 ||
      derivePendingUserInputs(currentThread.activities).some((request) => request.isBlocking) ||
      !isClaudeContinuationDraftEmpty(draft) ||
      promptRef.current.length !== 0 ||
      composerImagesRef.current.length !== 0 ||
      !sendContext ||
      sendContext.prompt.length !== 0 ||
      sendContext.images.length !== 0 ||
      sendContext.files.length !== 0 ||
      sendContext.selectedProvider !== "claudeAgent" ||
      !isClaudeResponseLimitFailureCurrent(
        claudeResponseLimitFailure,
        currentThread,
        draft?.activeProvider ?? currentThread?.modelSelection.instanceId ?? null,
      ) ||
      sendContext.selectedModelSelection.instanceId !== claudeResponseLimitFailure.instanceId
    ) {
      return;
    }
    // The existing atomic empty-content transition preserves model/effort,
    // account, permission mode and all other composer settings verbatim.
    if (
      !draftStore.restoreComposerContentIfEmpty(composerDraftTarget, {
        prompt: CLAUDE_SHORTER_CONTINUATION_PROMPT,
        images: [],
        files: [],
      })
    ) {
      return;
    }
    promptRef.current = CLAUDE_SHORTER_CONTINUATION_PROMPT;
    composerRef.current?.resetCursorState({
      cursor: collapseExpandedComposerCursor(
        CLAUDE_SHORTER_CONTINUATION_PROMPT,
        CLAUDE_SHORTER_CONTINUATION_PROMPT.length,
      ),
      prompt: CLAUDE_SHORTER_CONTINUATION_PROMPT,
      detectTrigger: true,
    });
    // Focus is deferred until the editor reflects its new draft. Revalidate
    // that same failure and draft on the frame too, so navigation, a new turn
    // or user edits cannot make this older action steal another editor's focus.
    window.requestAnimationFrame(() => {
      const current = selectThreadByRef(useStore.getState(), routeThreadRef);
      const currentDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (
        chatViewMountedRef.current &&
        currentRouteThreadKeyRef.current === routeThreadKey &&
        currentDraft?.prompt === CLAUDE_SHORTER_CONTINUATION_PROMPT &&
        isClaudeResponseLimitFailureCurrent(
          claudeResponseLimitFailure,
          current,
          currentDraft.activeProvider ?? current?.modelSelection.instanceId ?? null,
        )
      ) {
        focusComposer();
      }
    });
  };

  const setPlanSidebarOpenForCurrentThread = useCallback(
    (open: boolean) => {
      if (routeKind === "server") {
        setPersistedPlanSidebarOpen(routeThreadKey, open);
        return;
      }
      setDraftPlanSidebarOpenByThreadKey((previous) =>
        previous[routeThreadKey] === open
          ? previous
          : {
              ...previous,
              [routeThreadKey]: open,
            },
      );
    },
    [routeKind, routeThreadKey, setPersistedPlanSidebarOpen],
  );

  const togglePlanSidebar = useCallback(() => {
    setPlanSidebarOpenForCurrentThread(!planSidebarOpen);
  }, [planSidebarOpen, setPlanSidebarOpenForCurrentThread]);
  const closePlanSidebar = useCallback(() => {
    setPlanSidebarOpenForCurrentThread(false);
  }, [setPlanSidebarOpenForCurrentThread]);
  const showSessionRail = useCallback(() => {
    setSessionRailDocked(true);
  }, [setSessionRailDocked]);
  const hideSessionRail = useCallback(() => {
    setSessionRailDocked(false);
  }, [setSessionRailDocked]);

  const persistThreadSettingsForNextTurn = useCallback(
    async (input: {
      thread: Thread;
      threadId: ThreadId;
      createdAt: string;
      modelSelection?: ModelSelection;
      interactionMode: ProviderInteractionMode;
    }) => {
      const api = readEnvironmentApi(input.thread.environmentId);
      if (!api) {
        return;
      }

      if (
        input.modelSelection !== undefined &&
        (input.modelSelection.model !== input.thread.modelSelection.model ||
          input.modelSelection.instanceId !== input.thread.modelSelection.instanceId ||
          JSON.stringify(input.modelSelection.options ?? null) !==
            JSON.stringify(input.thread.modelSelection.options ?? null))
      ) {
        await api.orchestration.dispatchCommand({
          type: "thread.meta.update",
          commandId: newCommandId(),
          threadId: input.threadId,
          modelSelection: input.modelSelection,
        });
      }

      if (input.thread.runtimeMode !== DEFAULT_RUNTIME_MODE) {
        await api.orchestration.dispatchCommand({
          type: "thread.runtime-mode.set",
          commandId: newCommandId(),
          threadId: input.threadId,
          runtimeMode: DEFAULT_RUNTIME_MODE,
          createdAt: input.createdAt,
        });
      }

      if (input.interactionMode !== input.thread.interactionMode) {
        await api.orchestration.dispatchCommand({
          type: "thread.interaction-mode.set",
          commandId: newCommandId(),
          threadId: input.threadId,
          interactionMode: input.interactionMode,
          createdAt: input.createdAt,
        });
      }
    },
    [],
  );

  // Debounce *showing* the scroll-away fade and scroll-to-bottom pill so they
  // don't flash during thread switches. LegendList fires scroll events with
  // isAtEnd=false while initialScrollAtEnd is settling; hiding is always immediate.
  const isCurrentMessageOffscreenBelowRef = useRef(false);
  const showScrollFadeDebouncer = useRef(
    new Debouncer(
      () => {
        if (timelineUserScrollIntentSinceResetRef.current && isAtEndRef.current === false) {
          setIsTimelineScrolledAway(true);
        }
      },
      { wait: 150 },
    ),
  );
  const showScrollToBottomDebouncer = useRef(
    new Debouncer(
      () => {
        if (timelineUserScrollIntentSinceResetRef.current && isAtEndRef.current === false) {
          setShowScrollToBottom(true);
        }
      },
      { wait: 150 },
    ),
  );
  const clearTimelineUserScrollIntentSettle = useCallback(() => {
    timelineUserScrollIntentSettleUntilMsRef.current = 0;
    if (timelineUserScrollIntentSettleTimeoutRef.current !== null) {
      window.clearTimeout(timelineUserScrollIntentSettleTimeoutRef.current);
      timelineUserScrollIntentSettleTimeoutRef.current = null;
    }
    timelineProgrammaticReviewUntilMsRef.current = 0;
    if (timelineProgrammaticReviewSettleTimeoutRef.current !== null) {
      window.clearTimeout(timelineProgrammaticReviewSettleTimeoutRef.current);
      timelineProgrammaticReviewSettleTimeoutRef.current = null;
    }
  }, []);
  const hideScrollToBottom = useCallback(
    (reason = "hide-scroll-to-bottom") => {
      const isStateChanging =
        !isAtEndRef.current ||
        isCurrentMessageOffscreenBelowRef.current ||
        timelineUserScrollIntentSinceResetRef.current ||
        !timelineAutoFollowTail ||
        isTimelineScrolledAway ||
        showScrollToBottom;
      if (isStateChanging || reason.startsWith("local-message-submit")) {
        recordChatViewTimelineScrollDebugEvent(reason, {
          previousIsAtEnd: isAtEndRef.current,
          previousCurrentMessageOffscreenBelow: isCurrentMessageOffscreenBelowRef.current,
          previousUserScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
          previousAutoFollowTail: timelineAutoFollowTail,
          previousTimelineScrolledAway: isTimelineScrolledAway,
          previousShowScrollToBottom: showScrollToBottom,
        });
      }
      isAtEndRef.current = true;
      isCurrentMessageOffscreenBelowRef.current = false;
      timelineUserScrollIntentSinceResetRef.current = false;
      clearTimelineUserScrollIntentSettle();
      setTimelineAutoFollowTail(true);
      showScrollFadeDebouncer.current.cancel();
      showScrollToBottomDebouncer.current.cancel();
      setIsTimelineScrolledAway(false);
      setShowScrollToBottom(false);
    },
    [
      clearTimelineUserScrollIntentSettle,
      isTimelineScrolledAway,
      recordChatViewTimelineScrollDebugEvent,
      showScrollToBottom,
      timelineAutoFollowTail,
    ],
  );

  // Scroll helpers — LegendList handles auto-scroll via maintainScrollAtEnd.
  const scrollToEnd = useCallback(
    (animated = false) => {
      const shouldAnimate = animated && !prefersReducedMotion();
      timelineForcedScrollGenerationRef.current += 1;
      recordChatViewTimelineScrollDebugEvent("scroll-to-end-requested", {
        animated: shouldAnimate,
      });
      hideScrollToBottom("scroll-to-end-hide-pill");
      void legendListRef.current?.scrollToEnd?.({ animated: shouldAnimate });
    },
    [hideScrollToBottom, recordChatViewTimelineScrollDebugEvent],
  );
  const keepSendingTabOpen = useCallback(() => {
    // Sending commits to this chat before any asynchronous preparation or ACK.
    // keepOpen only promotes an existing scoped preview: it never opens a
    // dismissed tab, changes focus, or affects another server's same chat id.
    useDeskStore.getState().dispatch({
      type: "keepOpen",
      tabKey: deskTabKey({ kind: "server", threadRef: routeThreadRef }),
    });
  }, [routeThreadRef]);

  const pinTimelineToEndForLocalMessage = useCallback(() => {
    // Sending a local user message is an explicit request to move to the new
    // conversation tail. Do not trust LegendList's last scroll measurement
    // here: composer resize, virtual row replacement, and pending work rows can
    // briefly report "not at end" even though the user's next action should be
    // anchored to the prompt they just submitted.
    const forcedScrollGeneration = timelineForcedScrollGenerationRef.current + 1;
    timelineForcedScrollGenerationRef.current = forcedScrollGeneration;
    recordChatViewTimelineScrollDebugEvent("local-message-submit-pin-start", {
      previousIsAtEnd: isAtEndRef.current,
      previousUserScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
      previousAutoFollowTail: timelineAutoFollowTail,
      previousShowScrollToBottom: showScrollToBottom,
      listAvailable: legendListRef.current !== null,
    });
    hideScrollToBottom("local-message-submit-hide-pill");
    isCurrentMessageTopOffscreenAboveRef.current = false;
    setIsCurrentMessageTopOffscreenAbove(false);
    setStickTimelineToEndRevision((revision) => revision + 1);
    void legendListRef.current?.scrollToEnd?.({ animated: false });
    window.requestAnimationFrame(() => {
      if (forcedScrollGeneration !== timelineForcedScrollGenerationRef.current) {
        return;
      }
      recordChatViewTimelineScrollDebugEvent("local-message-submit-pin-raf-1");
      void legendListRef.current?.scrollToEnd?.({ animated: false });
      window.requestAnimationFrame(() => {
        if (forcedScrollGeneration !== timelineForcedScrollGenerationRef.current) {
          return;
        }
        recordChatViewTimelineScrollDebugEvent("local-message-submit-pin-raf-2");
        void legendListRef.current?.scrollToEnd?.({ animated: false });
      });
    });
  }, [
    hideScrollToBottom,
    recordChatViewTimelineScrollDebugEvent,
    showScrollToBottom,
    timelineAutoFollowTail,
  ]);
  const onIsAtEndChange = useCallback(
    (isAtEnd: boolean) => {
      if (isAtEnd) {
        if (Date.now() <= timelineProgrammaticReviewUntilMsRef.current) {
          recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
            isAtEnd,
            action: "preserve-programmatic-review-scroll",
          });
          timelineUserScrollIntentSinceResetRef.current = true;
          setTimelineAutoFollowTail(false);
          return;
        }
        if (
          shouldPreserveTimelineScrollReviewIntent({
            lastKnownAtEnd: isAtEndRef.current,
            userScrollIntentSinceReset: timelineUserScrollIntentSinceResetRef.current,
            userScrollIntentSettleUntilMs: timelineUserScrollIntentSettleUntilMsRef.current,
            nowMs: Date.now(),
          })
        ) {
          recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
            isAtEnd,
            action: "preserve-user-scroll-intent-during-settle",
            settleUntilMs: timelineUserScrollIntentSettleUntilMsRef.current,
          });
          showScrollFadeDebouncer.current.cancel();
          showScrollToBottomDebouncer.current.cancel();
          isCurrentMessageOffscreenBelowRef.current = false;
          setIsTimelineScrolledAway(false);
          setShowScrollToBottom(false);
          setTimelineAutoFollowTail(false);
          return;
        }
        if (
          !isAtEndRef.current ||
          timelineUserScrollIntentSinceResetRef.current ||
          !timelineAutoFollowTail ||
          showScrollToBottom
        ) {
          recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
            isAtEnd,
            action: "hide-pill",
          });
        }
        hideScrollToBottom("timeline-reported-at-end");
        return;
      }

      timelineProgrammaticReviewUntilMsRef.current = 0;
      if (timelineProgrammaticReviewSettleTimeoutRef.current !== null) {
        window.clearTimeout(timelineProgrammaticReviewSettleTimeoutRef.current);
        timelineProgrammaticReviewSettleTimeoutRef.current = null;
      }

      if (!timelineUserScrollIntentSinceResetRef.current) {
        recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
          isAtEnd,
          action: "ignore-without-user-scroll-intent",
        });
        showScrollFadeDebouncer.current.cancel();
        showScrollToBottomDebouncer.current.cancel();
        isCurrentMessageOffscreenBelowRef.current = false;
        setIsTimelineScrolledAway(false);
        setShowScrollToBottom(false);
        return;
      }

      if (isAtEndRef.current === false) return;
      clearTimelineUserScrollIntentSettle();
      recordChatViewTimelineScrollDebugEvent("timeline-is-at-end-change", {
        isAtEnd,
        action: "show-pill-after-debounce",
      });
      isAtEndRef.current = false;
      showScrollFadeDebouncer.current.maybeExecute();
      showScrollToBottomDebouncer.current.maybeExecute();
    },
    [
      clearTimelineUserScrollIntentSettle,
      hideScrollToBottom,
      recordChatViewTimelineScrollDebugEvent,
      showScrollToBottom,
      timelineAutoFollowTail,
    ],
  );
  const onCurrentMessageOffscreenBelowChange = useCallback((offscreenBelow: boolean) => {
    if (!offscreenBelow) {
      isCurrentMessageOffscreenBelowRef.current = false;
      return;
    }

    if (!timelineUserScrollIntentSinceResetRef.current) {
      isCurrentMessageOffscreenBelowRef.current = false;
      return;
    }

    if (isCurrentMessageOffscreenBelowRef.current) return;
    isCurrentMessageOffscreenBelowRef.current = true;
    if (isAtEndRef.current === false) {
      showScrollToBottomDebouncer.current.maybeExecute();
    }
  }, []);
  const onCurrentMessageTopOffscreenAboveChange = useCallback((topOffscreenAbove: boolean) => {
    if (isCurrentMessageTopOffscreenAboveRef.current === topOffscreenAbove) {
      return;
    }
    isCurrentMessageTopOffscreenAboveRef.current = topOffscreenAbove;
    setIsCurrentMessageTopOffscreenAbove(topOffscreenAbove);
  }, []);
  const scrollToCurrentMessageTop = useCallback(
    (animated = true) => {
      const list = legendListRef.current;
      const state = list?.getState?.();
      const scroller = list?.getScrollableNode?.() ?? null;
      const target = state ? resolveTimelineCurrentMessageTopTarget(state, { scroller }) : null;
      if (!target) {
        return;
      }

      const currentScroll =
        scroller && typeof scroller.scrollTop === "number" && Number.isFinite(scroller.scrollTop)
          ? scroller.scrollTop
          : typeof state?.scroll === "number" && Number.isFinite(state.scroll)
            ? state.scroll
            : null;
      if (currentScroll !== null && target.offset >= currentScroll - 8) {
        return;
      }

      timelineForcedScrollGenerationRef.current += 1;
      cancelTimelineStickToEndRef.current?.();
      clearTimelineUserScrollIntentSettle();
      timelineProgrammaticReviewUntilMsRef.current =
        Date.now() + TIMELINE_PROGRAMMATIC_REVIEW_SETTLE_MS;
      timelineUserScrollIntentSinceResetRef.current = true;
      isAtEndRef.current = false;
      setTimelineAutoFollowTail(false);
      showScrollFadeDebouncer.current.cancel();
      showScrollToBottomDebouncer.current.cancel();
      setIsTimelineScrolledAway(true);
      setShowScrollToBottom(true);

      const shouldAnimate = animated && !prefersReducedMotion();
      recordChatViewTimelineScrollDebugEvent("scroll-to-current-message-top-requested", {
        animated: shouldAnimate,
        targetIndex: target.index,
        targetOffset: target.offset,
      });

      if (typeof list?.scrollToOffset === "function") {
        void list.scrollToOffset({ offset: target.offset, animated: shouldAnimate });
      } else if (scroller && typeof scroller.scrollTo === "function") {
        scroller.scrollTo({
          top: target.offset,
          behavior: shouldAnimate ? "smooth" : "auto",
        });
      } else {
        void list?.scrollToIndex?.({
          index: target.index,
          animated: shouldAnimate,
          viewPosition: 0,
        });
      }

      timelineProgrammaticReviewSettleTimeoutRef.current = window.setTimeout(() => {
        timelineProgrammaticReviewSettleTimeoutRef.current = null;
        if (timelineProgrammaticReviewUntilMsRef.current === 0) {
          return;
        }
        timelineProgrammaticReviewUntilMsRef.current = 0;
        const settledState = legendListRef.current?.getState?.();
        if (!settledState) {
          return;
        }
        const settledScroller = legendListRef.current?.getScrollableNode?.() ?? null;
        if (isTimelineScrolledToEnd(settledState)) {
          onIsAtEndChange(true);
        }
        const position = measureTimelineCurrentMessagePosition(settledState, {
          scroller: settledScroller,
        });
        onCurrentMessageOffscreenBelowChange(position.offscreenBelow);
        onCurrentMessageTopOffscreenAboveChange(position.topOffscreenAbove);
      }, TIMELINE_PROGRAMMATIC_REVIEW_SETTLE_MS);
    },
    [
      clearTimelineUserScrollIntentSettle,
      onCurrentMessageOffscreenBelowChange,
      onCurrentMessageTopOffscreenAboveChange,
      onIsAtEndChange,
      recordChatViewTimelineScrollDebugEvent,
    ],
  );
  const onTimelineUserScrollIntent = useCallback(() => {
    timelineForcedScrollGenerationRef.current += 1;
    clearTimelineUserScrollIntentSettle();
    const settleUntilMs = Date.now() + TIMELINE_USER_SCROLL_INTENT_SETTLE_MS;
    timelineUserScrollIntentSettleUntilMsRef.current = settleUntilMs;
    recordChatViewTimelineScrollDebugEvent("timeline-user-scroll-intent", {
      previousAutoFollowTail: timelineAutoFollowTail,
      previousTimelineScrolledAway: isTimelineScrolledAway,
      previousShowScrollToBottom: showScrollToBottom,
      settleUntilMs,
    });
    timelineUserScrollIntentSinceResetRef.current = true;
    setTimelineAutoFollowTail(false);

    // A wheel event can precede LegendList's updated measurement. Re-read once
    // the gesture has settled: a real upward move becomes detached, while a
    // no-op gesture at the physical tail safely resumes normal following.
    timelineUserScrollIntentSettleTimeoutRef.current = window.setTimeout(() => {
      timelineUserScrollIntentSettleTimeoutRef.current = null;
      timelineUserScrollIntentSettleUntilMsRef.current = 0;
      if (!timelineUserScrollIntentSinceResetRef.current || isAtEndRef.current === false) {
        return;
      }
      const state = legendListRef.current?.getState?.();
      if (state) {
        onIsAtEndChange(isTimelineScrolledToEnd(state));
        const scroller = legendListRef.current?.getScrollableNode?.() ?? null;
        const position = measureTimelineCurrentMessagePosition(state, { scroller });
        onCurrentMessageOffscreenBelowChange(position.offscreenBelow);
        onCurrentMessageTopOffscreenAboveChange(position.topOffscreenAbove);
      }
    }, TIMELINE_USER_SCROLL_INTENT_SETTLE_MS);
  }, [
    clearTimelineUserScrollIntentSettle,
    isTimelineScrolledAway,
    onIsAtEndChange,
    onCurrentMessageOffscreenBelowChange,
    onCurrentMessageTopOffscreenAboveChange,
    recordChatViewTimelineScrollDebugEvent,
    showScrollToBottom,
    timelineAutoFollowTail,
  ]);

  useEffect(
    () => () => {
      clearTimelineUserScrollIntentSettle();
      showScrollFadeDebouncer.current.cancel();
      showScrollToBottomDebouncer.current.cancel();
    },
    [clearTimelineUserScrollIntentSettle],
  );

  useEffect(() => {
    recordTimelineScrollDebugEvent({
      source: "ChatView",
      reason: "active-thread-scroll-state-reset",
      activeThreadId: activeThread?.id ?? null,
      activeTurnId: null,
      details: {
        activeThreadId: activeThread?.id ?? null,
      },
    });
    timelineForcedScrollGenerationRef.current += 1;
    const following = initialTimelinePosition?.following ?? true;
    const currentMessageOffscreenBelow =
      !following && Boolean(initialTimelinePosition?.currentMessageOffscreenBelow);
    const currentMessageTopOffscreenAbove = Boolean(
      initialTimelinePosition?.currentMessageTopOffscreenAbove,
    );
    isAtEndRef.current = following;
    isCurrentMessageOffscreenBelowRef.current = currentMessageOffscreenBelow;
    isCurrentMessageTopOffscreenAboveRef.current = currentMessageTopOffscreenAbove;
    timelineUserScrollIntentSinceResetRef.current = !following;
    clearTimelineUserScrollIntentSettle();
    setTimelineAutoFollowTail(following);
    showScrollFadeDebouncer.current.cancel();
    showScrollToBottomDebouncer.current.cancel();
    setIsTimelineScrolledAway(!following);
    setShowScrollToBottom(!following);
    setIsCurrentMessageTopOffscreenAbove(currentMessageTopOffscreenAbove);
  }, [
    activeThread?.id,
    clearTimelineUserScrollIntentSettle,
    recordTimelineScrollDebugEvent,
    initialTimelinePosition,
  ]);

  // The optional side panel is now reserved for a completed, authored plan
  // document. Runtime todo snapshots stay in the composer progress popover and
  // must never create a side panel or steal horizontal space from the chat.
  useEffect(() => {
    if (!autoOpenPlanSidebar) return;
    if (!visibleSidebarProposedPlan) return;
    if (!latestTurnSettled) return;
    if (!hasPlanSidebarContent) return;
    if (planSidebarOpen) return;
    // Once the user has explicitly opened or closed the plan panel for this
    // thread, that thread-local preference wins over later authored plans.
    if (planSidebarOpenPreference !== undefined) return;
    const latestTurnId = activeLatestTurn?.turnId ?? null;
    if (!latestTurnId || visibleSidebarProposedPlan.turnId !== latestTurnId) return;
    setPlanSidebarOpenForCurrentThread(true);
  }, [
    activeLatestTurn?.turnId,
    autoOpenPlanSidebar,
    hasPlanSidebarContent,
    latestTurnSettled,
    planSidebarOpen,
    planSidebarOpenPreference,
    setPlanSidebarOpenForCurrentThread,
    visibleSidebarProposedPlan,
  ]);

  useEffect(() => {
    setIsRevertingCheckpoint(false);
  }, [activeThread?.id]);

  // Auto-focusing the composer when a thread opens pops the on-screen keyboard
  // on mobile, which is disruptive when the user is just browsing threads. Skip
  // auto-focus on mobile; the user can tap the composer to focus it (the mobile
  // composer stays collapsed until then). Desktop behavior is unchanged.
  useEffect(() => {
    if (!activeThread?.id) return;
    if (pane.autoFocusComposer === false) return;
    if (!pane.active || !pane.visible) return;
    if (isMobile || hasOnScreenKeyboard) return;
    const frame = window.requestAnimationFrame(() => {
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [
    activeThread?.id,
    focusComposer,
    hasOnScreenKeyboard,
    isMobile,
    pane.active,
    pane.visible,
    pane.autoFocusComposer,
  ]);

  useEffect(() => {
    if (!activeThread?.id) return;
    if (optimisticOwner !== routeThreadKey) return;
    if (activeThread.messages.length === 0) {
      return;
    }
    const serverIds = new Set(activeThread.messages.map((message) => message.id));
    const removedMessages = optimisticUserMessages.filter((message) => serverIds.has(message.id));
    if (removedMessages.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => !serverIds.has(message.id)),
      );
    }, 0);
    for (const removedMessage of removedMessages) {
      const previewUrls = collectUserMessageBlobPreviewUrls(removedMessage);
      if (previewUrls.length > 0) {
        handoffAttachmentPreviews(removedMessage.id, previewUrls);
        continue;
      }
      revokeUserMessagePreviewUrls(removedMessage);
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    activeThread?.id,
    activeThread?.messages,
    handoffAttachmentPreviews,
    optimisticUserMessages,
    optimisticOwner,
    routeThreadKey,
  ]);

  useEffect(() => {
    setOptimisticOwner(routeThreadKey);
    setOptimisticUserMessages((existing) => {
      for (const message of existing) {
        revokeUserMessagePreviewUrls(message);
      }
      return [];
    });
    resetLocalDispatch();
    setExpandedImage(null);
  }, [draftId, resetLocalDispatch, routeThreadKey]);

  const closeExpandedImage = useCallback(() => {
    setExpandedImage(null);
  }, []);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (!pane.active || !pane.visible) return;
      if (!activeThreadId || useCommandPaletteStore.getState().open || event.defaultPrevented) {
        return;
      }
      const shortcutContext = {
        modelPickerOpen: readComposerHandle(composerRef)?.isModelPickerOpen() ?? false,
      };

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (!command) return;

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        readComposerHandle(composerRef)?.toggleModelPicker();
        return;
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [activeThreadId, composerRef, keybindings, pane.active, pane.visible]);

  const readComposerSnapshotForDispatch = (): ComposerSendSnapshot | null => {
    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx || !activeThread) return null;
    const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    const selectedInstance = sendCtx.selectedModelSelection.instanceId;
    const destination = providerStatuses.find(
      (provider) => provider.instanceId === selectedInstance,
    );
    const contentScope = astreaContentScope(destination);
    if (
      sendCtx.selectedProvider === "axiom" ||
      destination?.driver === "axiom" ||
      selectedInstance === "axiom" ||
      draft?.nativeInstanceId ||
      activeThread.session?.provider === "axiom" ||
      settings.providerInstances?.[selectedInstance]?.driver === "axiom"
    ) {
      if (
        !contentScope ||
        sendCtx.selectedProvider !== "axiom" ||
        draft?.nativeContentScope !== contentScope ||
        draft.nativeInstanceId !== selectedInstance
      ) {
        setThreadError(
          activeThread.id,
          uiText(
            "Sign in and update AstreaAI to enable encrypted chat storage.",
            undefined,
            undefined,
            uiLocale,
          ),
        );
        return null;
      }
    }
    if (
      sendCtx.images.length > 0 &&
      !modelAcceptsImages(
        getProviderModelCapabilities(
          sendCtx.selectedProviderModels,
          sendCtx.selectedModel,
          sendCtx.selectedProvider,
        ),
        sendCtx.selectedModel,
      )
    ) {
      setThreadError(activeThread.id, UNSUPPORTED_MODEL_IMAGES_MESSAGE);
      return null;
    }
    let files: import("@cafecode/contracts").ChatFileAttachment[];
    try {
      files = readyComposerFiles(sendCtx.files, environmentId, activeThread.id);
    } catch {
      setThreadError(
        activeThread.id,
        uiText(
          "Finish or remove every file upload before sending. Files must belong to this thread and environment.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return null;
    }
    const attachmentIssue = validateComposerAttachmentsForProvider({
      provider: sendCtx.selectedProvider,
      images: sendCtx.images,
      files,
      locale: uiLocale,
    });
    if (attachmentIssue) {
      setThreadError(activeThread.id, attachmentIssue);
      return null;
    }
    return {
      promptText: promptRef.current,
      images: [...sendCtx.images],
      files,
      provider: sendCtx.selectedProvider,
      model: sendCtx.selectedModel,
      providerModels: sendCtx.selectedProviderModels,
      promptEffort: sendCtx.selectedPromptEffort,
      modelSelection: sendCtx.selectedModelSelection,
      ...(sendCtx.selectedProvider === "axiom"
        ? {
            astreaContentScope: contentScope,
            ...(sendCtx.axiomCommand ? { axiomCommand: sendCtx.axiomCommand } : {}),
            axiomWebEnabled: sendCtx.axiomWebEnabled === true,
            ...(sendCtx.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: sendCtx.axiomMcpRevision }
              : {}),
          }
        : {}),
      ...(sendCtx.selectedProvider === "claudeAgent" && sendCtx.deliveryPriority !== undefined
        ? { deliveryPriority: sendCtx.deliveryPriority }
        : {}),
      ...(sendCtx.subagentLimits !== undefined
        ? { subagentLimits: { ...sendCtx.subagentLimits } }
        : {}),
      ...(sendCtx.codexContextWindowOverride !== undefined
        ? { codexContextWindowOverride: sendCtx.codexContextWindowOverride }
        : {}),
      ...(sendCtx.codexPostTurnPercent !== undefined
        ? { codexPostTurnPercent: sendCtx.codexPostTurnPercent }
        : {}),
      runtimeMode,
      interactionMode: chatInteractionModeForServer(environmentId, sendCtx.selectedProvider),
    };
  };

  const outgoingTextForSnapshot = (snapshot: ComposerSendSnapshot): string =>
    formatOutgoingPrompt({
      provider: snapshot.provider,
      model: snapshot.model,
      models: snapshot.providerModels,
      effort: snapshot.promptEffort,
      text: snapshot.promptText,
    });

  const clearActiveComposerContent = (expected: ComposerThreadDraftState | null) => {
    const current = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    // Persistence and steering ACKs may resolve after this view has closed and
    // the same chat has reopened. Only consume the content this attempt read;
    // a stale component must never erase the reopened editor's newer draft.
    // Content arrays are immutable in the draft store. Provider/default edits
    // may change the surrounding record without changing this exact payload.
    if (!sameComposerContent(current, expected)) return;
    clearComposerDraftContent(composerDraftTarget);
    if (!chatViewMountedRef.current || currentRouteThreadKeyRef.current !== routeThreadKey) return;
    promptRef.current = "";
    composerRef.current?.resetCursorState();
    // Desktop keeps its efficient type-send-type loop. On touch devices,
    // however, the primary action intentionally dismisses the software
    // keyboard after sending; scheduling focus here would race that dismissal
    // and reopen the mobile composer over the newly queued message.
    if (!hasOnScreenKeyboard) {
      scheduleComposerFocus();
    }
  };

  // An exact queue item or its promoted user message is positive evidence of
  // admission. An empty reconnect snapshot, another user's identical text, or
  // a terminal turn says nothing about this request. Never dispatch here.
  const observeEnqueue = useEffectEvent((attempt: UnconfirmedEnqueue) => {
    if (unconfirmedEnqueueRef.current !== attempt) return;
    attempt.reservation.release();
    setUnconfirmedEnqueue(null);
    if (attempt.draft) clearActiveComposerContent(attempt.draft);
  });
  useLayoutEffect(() => {
    if (!unconfirmedEnqueue || !serverThread) return;
    const { itemId } = unconfirmedEnqueue.command;
    if (
      serverThread.queuedFollowUps?.some((item) => item.id === itemId) ||
      serverThread.messages.some(
        (message) => message.role === "user" && message.id === MessageId.make(itemId),
      )
    ) {
      observeEnqueue(unconfirmedEnqueue);
    }
  }, [serverThread, unconfirmedEnqueue]);

  const restoreComposerSnapshotForRetry = (snapshot: ComposerSendSnapshot): boolean => {
    if (
      snapshot.astreaContentScope &&
      snapshot.astreaContentScope !==
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.nativeContentScope
    )
      return false;
    const retryComposerImages = snapshot.images.map(cloneComposerImageForRetry);
    const restored = restoreComposerDraftContentIfEmpty(composerDraftTarget, {
      prompt: snapshot.promptText,
      ...(snapshot.axiomCommand !== undefined ? { axiomCommand: snapshot.axiomCommand } : {}),
      ...(snapshot.axiomWebEnabled !== undefined
        ? {
            axiomWebEnabled: snapshot.axiomWebEnabled,
            ...(snapshot.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: snapshot.axiomMcpRevision }
              : {}),
            axiomWebInstanceId: snapshot.modelSelection.instanceId,
          }
        : {}),
      images: retryComposerImages,
      files: snapshot.files.map((file) =>
        composerFileFromAttachment(environmentId, activeThread!.id, file),
      ),
    });
    if (!restored) {
      for (const image of retryComposerImages) revokeBlobPreviewUrl(image.previewUrl);
      return false;
    }
    promptRef.current = snapshot.promptText;
    composerImagesRef.current = retryComposerImages;
    composerRef.current?.resetCursorState({
      cursor: collapseExpandedComposerCursor(snapshot.promptText, snapshot.promptText.length),
      prompt: snapshot.promptText,
      detectTrigger: true,
    });
    scheduleComposerFocus();
    return true;
  };

  // Shared setters synchronously publish to all panes before returning. A
  // late acknowledgement or explicit deletion retires only the matching row.
  const removeLocalUnsentRow = useCallback(
    (messageId: MessageId) => {
      const current = outboxRef.current;
      const row = current.rows.find((entry) => entry.message.id === messageId);
      if (!row) return;
      row.reservation.release();
      setOutbox({ rows: current.rows.filter((entry) => entry !== row) });
      revokeUserMessagePreviewUrls(row.message);
    },
    [outboxRef, setOutbox],
  );

  useEffect(() => {
    if (!serverMessages?.length || !outbox.rows.length) return;
    const delivered = new Set(
      serverMessages.filter((message) => message.role === "user").map((message) => message.id),
    );
    for (const row of outbox.rows) {
      if (delivered.has(row.message.id)) removeLocalUnsentRow(row.message.id);
    }
  }, [serverMessages, outbox, removeLocalUnsentRow]);

  // Edit moves an unsent message back into an empty composer and removes its
  // row, so the same text never sits in both places.
  const onEditFailedMessage = (messageId: MessageId) => {
    if (resendInFlightRef.current?.messageId === messageId) return;
    const row = outboxRef.current.rows.find((entry) => entry.message.id === messageId);
    if (!row?.message.sendFailed || !restoreComposerSnapshotForRetry(row.snapshot)) return;
    removeLocalUnsentRow(messageId);
  };

  const onDeleteFailedMessage = (messageId: MessageId) => {
    if (resendInFlightRef.current?.messageId === messageId) return;
    removeLocalUnsentRow(messageId);
  };

  // The server queue owns its items and their revision. Refuse to activate
  // an incompatible Muse steer without removing the item from that queue.
  const canActivateServerSteer = (thread: Thread, item: FollowUpQueueItem | ComposerSendSnapshot) =>
    canSteerMuseToThread(
      item,
      thread.session,
      selectThreadByRef(useStore.getState(), scopeThreadRef(thread.environmentId, thread.id)),
    );

  const enqueueFollowUpSnapshot = async (
    snapshot: ComposerSendSnapshot,
    options: {
      readonly preserveComposer?: boolean;
      readonly admittedDraft?: ComposerThreadDraftState | null;
      readonly id?: string;
      readonly activate?: boolean;
    } = {},
  ): Promise<boolean> => {
    if (!activeThread || sendInFlightRef.current || queueDispatchInFlightRef.current) return false;
    if (snapshot.provider === "axiom" && (!isServerFollowUpQueue || !snapshot.astreaContentScope)) {
      setThreadError(
        activeThread.id,
        uiText(
          "Update Cafe Code and AstreaAI to queue messages with encrypted storage.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return false;
    }
    const stopGenerationAtAdmission =
      manualStopGenerationByThreadIdRef.current[activeThread.id] ?? 0;
    const composerContentAtAdmission = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget);
    if (parseComposerCompactionCommand(snapshot.provider, snapshot.promptText) !== null) {
      setThreadError(
        activeThread.id,
        uiText(
          "Run /compact directly after the current turn finishes; compaction commands cannot be queued.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return false;
    }
    // Async answers have their own stable question identity. For ordinary
    // input, even a reconnect that changed capabilities must not fall through
    // to the legacy auto-dispatch queue while delivery is unresolved.
    const prior = options.id ? null : unconfirmedEnqueueRef.current;
    if (
      prior &&
      (!isServerFollowUpQueue ||
        !isServerThread ||
        prior.command.promptText !== snapshot.promptText ||
        !sameEnqueuePolicy(prior.command, snapshot))
    ) {
      setThreadError(
        activeThread.id,
        uiText(
          "Check the previous queue request before submitting a different message. Dismiss the queue warning to start a new request.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return false;
    }
    if (isServerFollowUpQueue && isServerThread) {
      const api = readEnvironmentApi(activeThread.environmentId);
      if (!api) {
        setThreadError(activeThread.id, "Cafe Code is not connected.");
        return false;
      }
      if (options.id) {
        const committed = activeThread.messages.find((message) => message.id === options.id);
        if (committed) return committed.text === outgoingTextForSnapshot(snapshot);
        const existingServer = activeThread.queuedFollowUps?.find((item) => item.id === options.id);
        if (existingServer) {
          if (existingServer.promptText !== snapshot.promptText) return false;
          if (options.activate) {
            const mode =
              phase === "running"
                ? existingServer.axiomCommand === undefined && activeProviderLiveSteerAvailable
                  ? "steer"
                  : "interrupt-and-send"
                : "auto";
            if (mode === "steer") {
              const queued = mappedServerFollowUpItems.find(
                (item) => item.id === existingServer.id,
              );
              if (!queued || !canActivateServerSteer(activeThread, queued)) return true;
            }
            try {
              await api.orchestration.dispatchCommand({
                type: "thread.follow-up.send-now",
                commandId: newCommandId(),
                threadId: activeThread.id,
                itemId: existingServer.id,
                expectedRevision: existingServer.revision,
                mode,
                createdAt: new Date().toISOString(),
              });
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              if (!msg.includes("was not found")) {
                setThreadError(
                  activeThread.id,
                  describeSendFailureMessage(
                    error,
                    uiText("Failed to send queued follow-up.", undefined, undefined, uiLocale),
                  ),
                );
                return false;
              }
            }
          }
          return true;
        }
      }
      if (enqueueOwner.retired) return false;
      let reservation = options.id
        ? null
        : enqueueRegistry.reserve(
            routeThreadRef,
            snapshot.images.reduce((sum, image) => sum + image.sizeBytes, 0),
            prior?.reservation,
          );
      if (!options.id && !reservation) {
        setThreadError(
          activeThread.id,
          uiText(
            "Resolve unsent messages before sending more. Your draft is still here.",
            undefined,
            undefined,
            uiLocale,
          ),
        );
        return false;
      }
      const itemId =
        prior?.command.itemId ?? FollowUpQueueItemId.make(options.id ?? newMessageId());
      const nowIso = new Date().toISOString();
      let submitted: ServerEnqueueCommand | null = null;
      setSendInFlight(true);
      try {
        // An explicit retry must submit the original command, including its
        // exact upload ids. Only the same immutable File objects in the same
        // slots may reuse those ids. Never stage another copy on an unknown ACK.
        const sources = prior?.stagedSources;
        const attachments =
          prior && sources
            ? [...prior.command.attachments.slice(0, sources.length), ...snapshot.files]
            : await buildAttachmentsForSnapshot(snapshot, routeThreadRef);
        if (prior) {
          // Inline images still require byte equality. A newly attached file
          // with identical name and size must never borrow an old command.
          const previous = prior.command.attachments;
          if (
            (sources &&
              (sources.length !== snapshot.images.length ||
                sources.some((source, index) => {
                  const current = snapshot.images[index];
                  return (
                    !current ||
                    source.file !== current.file ||
                    source.persistedAttachmentId !== current.persistedAttachmentId ||
                    source.persistedEnvironmentId !== current.persistedEnvironmentId
                  );
                }))) ||
            attachments.length !== previous.length ||
            attachments.some((attachment, index) => {
              const old = previous[index];
              return (
                !old ||
                old.name !== attachment.name ||
                old.mimeType !== attachment.mimeType ||
                old.sizeBytes !== attachment.sizeBytes ||
                (attachment.type === "image"
                  ? old.type !== "image" || old.dataUrl !== attachment.dataUrl
                  : old.type !== attachment.type || old.id !== attachment.id)
              );
            })
          ) {
            setThreadError(
              activeThread.id,
              uiText(
                "Attachments changed. Check the previous queue request before dismissing the warning and starting a new request.",
                undefined,
                undefined,
                uiLocale,
              ),
            );
            return false;
          }
          // The projection or a dismissal may have consumed it during image IO.
          if (unconfirmedEnqueueRef.current !== prior) return false;
        }
        if (enqueueOwner.retired) return false;
        submitted = prior?.command ?? {
          type: "thread.follow-up.enqueue",
          ...(snapshot.astreaContentScope
            ? { astreaContentScope: snapshot.astreaContentScope }
            : {}),
          commandId: newCommandId(),
          threadId: activeThread.id,
          itemId,
          promptText: snapshot.promptText,
          attachments,
          modelSelection: snapshot.modelSelection,
          ...(snapshot.deliveryPriority !== undefined
            ? { deliveryPriority: snapshot.deliveryPriority }
            : {}),
          ...(snapshot.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: snapshot.axiomWebEnabled }
            : {}),
          ...(snapshot.axiomCommand !== undefined ? { axiomCommand: snapshot.axiomCommand } : {}),
          ...(snapshot.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: snapshot.axiomMcpRevision }
            : {}),
          runtimeMode: snapshot.runtimeMode,
          interactionMode: snapshot.interactionMode,
          createdAt: nowIso,
        };
        await api.orchestration.dispatchCommand(submitted);
        submitted = null;
        if (enqueueOwner.retired) return false;
        if (prior) {
          prior.reservation.release();
          setUnconfirmedEnqueue((current) => (current === prior ? null : current));
        }
        const stoppedDuringEnqueue =
          options.activate &&
          (manualStopGenerationByThreadIdRef.current[activeThread.id] ?? 0) !==
            stopGenerationAtAdmission;
        if (currentRouteThreadKeyRef.current === routeThreadKey) {
          setThreadError(activeThread.id, null);
        }
        if (!options.preserveComposer) clearActiveComposerContent(composerContentAtAdmission);
        if (options.activate && !stoppedDuringEnqueue) {
          updateManualStopBarrier(activeThread.id, null);
          const mode =
            phase === "running"
              ? snapshot.axiomCommand === undefined && activeProviderLiveSteerAvailable
                ? "steer"
                : "interrupt-and-send"
              : "auto";
          if (mode === "steer" && !canActivateServerSteer(activeThread, snapshot)) return true;
          try {
            await api.orchestration.dispatchCommand({
              type: "thread.follow-up.send-now",
              commandId: newCommandId(),
              threadId: activeThread.id,
              itemId,
              expectedRevision: 1,
              mode,
              createdAt: new Date().toISOString(),
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (!msg.includes("was not found")) {
              throw error;
            }
          }
        }
        return true;
      } catch (error) {
        if (!options.id && submitted && isIndeterminateTransportError(error)) {
          // Only the actual enqueue RPC can create an uncertain delivery.
          // Never retain an unrelated (possibly still raw) draft read after
          // an earlier asynchronous steer preparation.
          const admitted =
            options.admittedDraft !== undefined
              ? options.admittedDraft
              : composerContentAtAdmission;
          if (!prior && reservation && !enqueueOwner.retired) {
            reservation.settled();
            setUnconfirmedEnqueue({
              reservation,
              command: submitted,
              ...(submitted.attachments.some((attachment) => attachment.type === "image-upload")
                ? { stagedSources: snapshot.images }
                : {}),
              draft: admitted?.prompt === snapshot.promptText ? admitted : null,
            });
            reservation = null;
          }
          return false;
        }
        setThreadError(
          activeThread.id,
          describeSendFailureMessage(
            error,
            uiText("Failed to queue follow-up message.", undefined, undefined, uiLocale),
          ),
        );
        return false;
      } finally {
        reservation?.release();
        setSendInFlight(false);
      }
    }
    // Async answers use a stable, scoped question identity as the durable queue
    // and eventual command/message id. A lost local ACK therefore cannot turn
    // an explicit answer into two provider submissions after reload.
    if (options.id) {
      const committed = activeThread.messages.find((message) => message.id === options.id);
      if (committed) return committed.text === outgoingTextForSnapshot(snapshot);
      const saved = queuePersistence.load(activeThread.environmentId);
      if (!saved.ok) {
        setThreadError(activeThread.id, saved.error);
        return false;
      }
      const existing = [...saved.value.pending, ...saved.value.claimed].find(
        (item) => item.threadId === activeThread.id && item.id === options.id,
      );
      // An uncertain answer receipt permits only an exact text retry. A second
      // view must never overwrite another answer or reuse its accepted command
      // identity with changed text, even when that item is already claimed.
      if (existing) {
        if (existing.promptText !== snapshot.promptText) return false;
        if (options.activate && existing.dispatchState === "pending" && phase === "running") {
          const item: FollowUpQueueItem = {
            ...snapshot,
            id: existing.id,
            environmentId: activeThread.environmentId,
            threadId: activeThread.id,
            queuedAt: existing.queuedAt,
            expanded: false,
            blockedReason: existing.blockedReason,
          };
          await dispatchSteerSnapshot(item, { queuedItem: item, independentAnswer: true });
        }
        return true;
      }
    }
    const queuedAt = new Date().toISOString();
    const item: FollowUpQueueItem = {
      ...snapshot,
      id: options.id ?? newMessageId(),
      environmentId: activeThread.environmentId,
      threadId: activeThread.id,
      queuedAt,
      expanded: false,
      blockedReason: null,
    };
    setSendInFlight(true);
    const save = () =>
      persistFollowUpQueues(activeThread.environmentId, { [item.threadId]: [item] });
    const saved = options.id
      ? await persistExactAsyncQuestionAnswer({
          id: item.id,
          threadId: item.threadId,
          text: item.promptText,
          save,
          read: () => queuePersistence.load(item.environmentId),
        })
      : await save();
    setSendInFlight(false);
    if (!saved.ok) {
      setThreadError(activeThread.id, saved.error);
      return false;
    }
    if (options.id && saved.value === "claimed") return true;
    const stoppedDuringPersistence =
      options.activate &&
      (manualStopGenerationByThreadIdRef.current[item.threadId] ?? 0) !== stopGenerationAtAdmission;
    let acceptedItem: FollowUpQueueItem = { ...item, dispatchState: "pending" };
    if (stoppedDuringPersistence) {
      acceptedItem = {
        ...acceptedItem,
        ...createQueuedFollowUpFeedback({ code: "stopped-before-send" }),
      };
      const parked = await queuePersistence.replacePending(item, acceptedItem);
      if (!parked.ok) {
        setThreadError(item.threadId, parked.error);
        return false;
      }
    }
    // The saved queue remains authoritative if routing changed during storage
    // I/O. Its normal hydration owns the next view's environment-specific state.
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return true;
    setFollowUpQueueByThreadId((current) => ({
      ...current,
      [activeThread.id]: [...(current[activeThread.id] ?? []), acceptedItem],
    }));
    setThreadError(activeThread.id, null);
    if (!options.preserveComposer) clearActiveComposerContent(composerContentAtAdmission);
    if (options.activate && !stoppedDuringPersistence) {
      updateManualStopBarrier(item.threadId, null);
      if (phase === "running")
        await dispatchSteerSnapshot(acceptedItem, {
          queuedItem: acceptedItem,
          independentAnswer: true,
        });
      else await dispatchFollowUpTurnStartRef.current?.(acceptedItem, { independentAnswer: true });
    }
    return true;
  };

  const enqueueAsyncQuestionAnswer = async (
    answer: string,
    question: AsyncQuestion,
  ): Promise<boolean | CafeSecretSendIssue> => {
    if (
      !activeThread ||
      !isServerThread ||
      isComposerConnecting ||
      activeEnvironmentUnavailable ||
      currentRouteThreadKeyRef.current !== routeThreadKey
    )
      return false;
    const threadId = activeThread.id;
    const api = readEnvironmentApi(environmentId);
    const readOwner = () => {
      if (
        !chatViewMountedRef.current ||
        currentRouteThreadKeyRef.current !== routeThreadKey ||
        readEnvironmentApi(environmentId) !== api
      )
        return null;
      const thread = selectThreadByRef(
        useStore.getState(),
        scopeThreadRef(environmentId, threadId),
      );
      const context = readComposerHandle(composerRef)?.getSendContext();
      if (
        !thread ||
        !context ||
        context.selectedProvider !== "codex" ||
        thread.session?.provider !== "codex" ||
        derivePhase(thread.session) !== phase ||
        thread.latestTurn?.turnId !== activeThread.latestTurn?.turnId ||
        thread.session.activeTurnId !== activeThread.session?.activeTurnId
      )
        return null;
      const activity = thread.activities.find((entry) => entry.id === question.activityId);
      const payload = activity?.payload as { handledQuestionIndexes?: number[] } | undefined;
      if (
        !activity ||
        activity.kind !== "provider.async-questions" ||
        question.questionIndex === undefined ||
        payload?.handledQuestionIndexes?.includes(question.questionIndex)
      )
        return null;
      // Only finite provider/send policy enters this owner key. The independent
      // main draft, its attachments, and the answer value never enter it.
      const intent = JSON.stringify([
        context.selectedProvider,
        context.selectedModelSelection,
        context.selectedPromptEffort,
        thread.runtimeMode,
        thread.interactionMode,
        thread.session.providerInstanceId,
        thread.session.subagentRuntimeId,
        thread.session.createdAt,
        thread.session.status,
        thread.session.activeTurnId,
        thread.latestTurn?.turnId,
        thread.latestTurn?.state,
        manualStopGenerationByThreadIdRef.current[threadId] ?? 0,
      ]);
      return { context, intent };
    };
    const captured = readOwner();
    if (!captured) return false;
    const isCurrent = () => readOwner()?.intent === captured.intent;
    const prepared = await prepareCafeSecretAnswersForSend({
      environmentId,
      threadId,
      instanceId: captured.context.selectedModelSelection.instanceId,
      driver: captured.context.selectedProvider,
      answers: { answer },
      isCurrent,
    });
    if (!isCurrent()) return false;
    if (!prepared.ok) return "cancelled" in prepared ? false : prepared.issue;
    const text = formatCodexAsyncQuestionAnswer(
      escapeCafeSecretSyntax(question.title),
      prepared.answers.answer as string,
    );
    if (text === null) return false;
    const sendCtx = captured.context;
    return enqueueFollowUpSnapshot(
      {
        promptText: text,
        images: [],
        files: [],
        provider: sendCtx.selectedProvider,
        model: sendCtx.selectedModel,
        providerModels: sendCtx.selectedProviderModels,
        promptEffort: sendCtx.selectedPromptEffort,
        modelSelection: sendCtx.selectedModelSelection,
        runtimeMode,
        interactionMode,
      },
      { preserveComposer: true, id: question.id, activate: true },
    );
  };

  const resolveAsyncQuestions = async (questions: readonly AsyncQuestion[]): Promise<boolean> => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread || !isServerThread) return false;
    const groups = new Map<string, number[]>();
    for (const question of questions) {
      if (!question.activityId || question.questionIndex === undefined) return false;
      const indexes = groups.get(question.activityId) ?? [];
      indexes.push(question.questionIndex);
      groups.set(question.activityId, indexes);
    }
    try {
      for (const [activityId, questionIndexes] of groups)
        await api.orchestration.dispatchCommand({
          type: "thread.async-questions.resolve",
          commandId: newCommandId(),
          threadId: activeThread.id,
          activityId: EventId.make(activityId),
          questionIndexes,
          createdAt: new Date().toISOString(),
        });
      return true;
    } catch {
      return false;
    }
  };

  const removeFollowUpQueueItem = useCallback(
    (targetThreadId: ThreadId, itemId: string, revoke: boolean) => {
      const removed = followUpQueueByThreadIdRef.current[targetThreadId]?.find(
        (item) => item.id === itemId,
      );
      if (removed && revoke) {
        revokeQueuedFollowUpPreviewUrls(removed);
      }
      setFollowUpQueueByThreadId((existing) => {
        const current = existing[targetThreadId] ?? EMPTY_FOLLOW_UP_QUEUE;
        const nextItems = current.filter((item) => item.id !== itemId);
        if (nextItems.length === current.length) return existing;
        const next = { ...existing };
        if (nextItems.length === 0) {
          delete next[targetThreadId];
        } else {
          next[targetThreadId] = nextItems;
        }
        return next;
      });
    },
    [followUpQueueByThreadIdRef, setFollowUpQueueByThreadId],
  );

  const blockFollowUpQueueItem = (targetThreadId: ThreadId, itemId: string, reason: string) => {
    setFollowUpQueueByThreadId((existing) => {
      const current = existing[targetThreadId] ?? EMPTY_FOLLOW_UP_QUEUE;
      let changed = false;
      const nextItems: FollowUpQueueItem[] = [];
      for (const item of current) {
        if (item.id !== itemId || item.blockedReason === reason) {
          nextItems.push(item);
          continue;
        }
        changed = true;
        nextItems.push({ ...item, blockedReason: reason });
      }
      if (!changed) return existing;
      return {
        ...existing,
        [targetThreadId]: nextItems,
      };
    });
  };

  const dispatchFollowUpTurnStart = async (
    item: FollowUpQueueItem,
    options?: { independentAnswer?: boolean },
  ) => {
    if (!ownsQueuedThread(item.environmentId, item.threadId) || item.provider === "axiom") return;
    if (manualStopBarrierByThreadIdRef.current[item.threadId] !== undefined) return;
    // A Stop followed by a newer explicit input may clear the visible barrier
    // while this older attempt is still preparing attachments/settings. The
    // monotonic, shared thread generation fences that old continuation even
    // across a pane close/remount; checking only the current boolean cannot.
    const stopGeneration = manualStopGenerationByThreadIdRef.current[item.threadId] ?? 0;
    const wasStoppedDuringPreparation = () =>
      manualStopBarrierByThreadIdRef.current[item.threadId] !== undefined ||
      (manualStopGenerationByThreadIdRef.current[item.threadId] ?? 0) !== stopGeneration;
    const stoppedBeforeSubmissionMessage = "Held after Stop. Send it when you're ready.";
    if (
      item.dispatchState === "claimed" ||
      (item.automaticSteerRetry && item.blockedReason !== null)
    )
      return;
    if (
      !options?.independentAnswer &&
      useComposerDraftStore
        .getState()
        .getComposerDraft(scopeThreadRef(item.environmentId, item.threadId))?.queueEditingItemId
    )
      return;
    const queuedThread = resolveQueuedFollowUpThread(item);
    if (!queuedThread) {
      blockFollowUpQueueItem(
        item.threadId,
        item.id,
        uiText("Thread is not loaded yet.", undefined, undefined, uiLocale),
      );
      return;
    }
    const api = readEnvironmentApi(queuedThread.environmentId);
    if (!api) {
      blockFollowUpQueueItem(
        item.threadId,
        item.id,
        uiText("Cafe Code is not connected.", undefined, undefined, uiLocale),
      );
      return;
    }
    if (isThreadEnvironmentUnavailable(queuedThread)) {
      blockFollowUpQueueItem(
        item.threadId,
        item.id,
        uiText("Cafe Code is not connected.", undefined, undefined, uiLocale),
      );
      return;
    }
    const queuedProject = resolveProjectForThread(queuedThread);
    if (queuedThread.projectId === null && !supportsStandaloneChats(queuedThread.environmentId)) {
      blockFollowUpQueueItem(
        item.threadId,
        item.id,
        uiText(
          "Update the server to send messages in standalone chats.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    if (queuedThread.projectId !== null && !queuedProject) {
      blockFollowUpQueueItem(
        item.threadId,
        item.id,
        uiText("Project metadata is not loaded yet.", undefined, undefined, uiLocale),
      );
      return;
    }
    if (
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current ||
      queuedFollowUpPendingDispatchByThreadIdRef.current[item.threadId] !== undefined
    ) {
      return;
    }

    const isVisibleThread =
      activeThread?.environmentId === queuedThread.environmentId &&
      activeThread.id === queuedThread.id;
    setQueueDispatchInFlight(true);
    if (isVisibleThread) {
      setSendInFlight(true);
      beginLocalDispatch();
    }

    // Automatic retry items retain the original durable message identity.
    // This lets a successful provider receipt or turn retarget survive reload
    // and prevents the old failure activity from manufacturing another copy.
    const messageIdForSend = item.automaticSteerRetry?.sourceMessageId ?? MessageId.make(item.id);
    const commandIdForSend = item.automaticSteerRetry ? newCommandId() : CommandId.make(item.id);
    const claim: FollowUpQueueClaim = {
      environmentId: item.environmentId,
      threadId: item.threadId,
      itemId: item.id,
      messageId: messageIdForSend,
      commandId: commandIdForSend,
    };
    const parkUnattemptedItem = async (reason: string) => {
      if (item.automaticSteerRetry) return;
      // A pending item is safe to retry, but retry is still explicit after a
      // Stop or preparation failure. Persist its blocked flag through exact
      // compare-and-replace so reloading cannot silently resume stopped work.
      const parked = await queuePersistence.replacePending(item, {
        ...item,
        blockedReason: reason,
      });
      if (!parked.ok)
        toastManager.add({
          type: "error",
          title: uiText(
            "Queued message was not sent, but its paused state could not be saved",
            undefined,
            undefined,
            uiLocale,
          ),
          description: parked.error,
        });
    };
    if (!item.automaticSteerRetry) {
      const saved =
        item.dispatchState === undefined
          ? await persistFollowUpQueues(item.environmentId, { [item.threadId]: [item] })
          : { ok: true as const };
      if (!saved.ok) {
        blockFollowUpQueueItem(item.threadId, item.id, saved.error);
        setQueueDispatchInFlight(false);
        if (isVisibleThread) {
          setSendInFlight(false);
          resetLocalDispatch();
        }
        return;
      }
      if (wasStoppedDuringPreparation()) {
        const stoppedDisplayMessage = uiText(
          "Held after Stop. Send it when you're ready.",
          undefined,
          undefined,
          uiLocale,
        );
        await parkUnattemptedItem(stoppedDisplayMessage);
        blockFollowUpQueueItem(item.threadId, item.id, stoppedDisplayMessage);
        setQueueDispatchInFlight(false);
        if (isVisibleThread) {
          setSendInFlight(false);
          resetLocalDispatch();
        }
        return;
      }
    }
    // Queue age belongs to the shelf. The transcript and dispatch observation
    // must start at delivery, after any replies received while this item waited.
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = outgoingTextForSnapshot(item);
    const optimisticAttachments = optimisticAttachmentsForSnapshot(item);
    const turnAttachmentsPromise = buildAttachmentsForSnapshot(
      item,
      scopeThreadRef(queuedThread.environmentId, queuedThread.id),
    );

    setQueuedFollowUpPendingDispatch(
      {
        environmentId: queuedThread.environmentId,
        threadId: queuedThread.id,
        messageId: messageIdForSend,
        dispatchedAt: messageCreatedAt,
      },
      item.threadId,
    );
    removeFollowUpQueueItem(item.threadId, item.id, false);
    if (isVisibleThread) {
      pinTimelineToEndForLocalMessage();
      setOptimisticUserMessages((existing) => [
        ...existing,
        {
          id: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
          createdAt: messageCreatedAt,
          streaming: false,
        },
      ]);
    }

    let turnStartSucceeded = false;
    let providerSubmissionAttempted = false;
    let stoppedBeforeSubmission = false;
    const turnInteractionMode = chatInteractionModeForServer(item.environmentId, item.provider);
    try {
      // Observe both parallel preparations immediately so an early attachment
      // rejection cannot become unhandled while settings persistence is slow.
      const [, turnAttachments] = await Promise.all([
        persistThreadSettingsForNextTurn({
          thread: queuedThread,
          threadId: item.threadId,
          createdAt: messageCreatedAt,
          modelSelection: item.modelSelection,
          interactionMode: turnInteractionMode,
        }),
        turnAttachmentsPromise,
      ]);
      if (wasStoppedDuringPreparation()) {
        stoppedBeforeSubmission = true;
        throw new LocalChatActionError(stoppedBeforeSubmissionMessage);
      }
      // Claim only at the actual delivery boundary, after all awaited setup.
      // Stop during setup leaves a definitely unattempted durable pending item,
      // rather than manufacturing an ambiguous claim that cannot be retried.
      // Keep claim + provider submission in the same synchronous continuation:
      // no user Stop event can interleave between the final fence and I/O.
      if (!item.automaticSteerRetry) {
        const claimed = queuePersistence.claim(claim, item);
        if (!claimed.ok) throw new LocalChatActionError(claimed.error);
      }
      providerSubmissionAttempted = true;
      // Concurrency belongs to the chat, not the queued message. Omit the
      // optional replacement here so the server reads its current durable
      // policy; an edit made during awaited attachment preparation must not
      // be overwritten by the older queuedThread snapshot.
      await api.orchestration.dispatchCommand({
        type: "thread.turn.start",
        commandId: commandIdForSend,
        threadId: item.threadId,
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          attachments: turnAttachments,
        },
        modelSelection: item.modelSelection,
        ...(item.deliveryPriority !== undefined ? { deliveryPriority: item.deliveryPriority } : {}),
        ...(item.axiomCommand !== undefined ? { axiomCommand: item.axiomCommand } : {}),
        ...(item.axiomWebEnabled !== undefined ? { axiomWebEnabled: item.axiomWebEnabled } : {}),
        ...(item.axiomMcpRevision !== undefined ? { axiomMcpRevision: item.axiomMcpRevision } : {}),
        titleSeed: queuedThread.title,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: turnInteractionMode,
        createdAt: messageCreatedAt,
      });

      turnStartSucceeded = true;
      if (!item.automaticSteerRetry) {
        const settled = queuePersistence.settleClaim(claim);
        if (!settled.ok)
          toastManager.add({
            type: "error",
            title: uiText(
              "Message accepted, but queue cleanup failed",
              undefined,
              undefined,
              uiLocale,
            ),
            description: settled.error,
          });
      }
      setThreadError(item.threadId, null);
    } catch (err) {
      if (isVisibleThread) {
        setOptimisticUserMessages((existing) => {
          const removed = existing.filter((message) => message.id === messageIdForSend);
          for (const message of removed) {
            revokeUserMessagePreviewUrls(message);
          }
          return existing.filter((message) => message.id !== messageIdForSend);
        });
      }
      // Preserve the canonical thrown error for delivery normalization while
      // localizing this Cafe-owned Stop explanation only at its display sink.
      const stoppedFeedback = stoppedBeforeSubmission
        ? createQueuedFollowUpFeedback({ code: "stopped-before-send" })
        : null;
      const queuedFollowUpError = stoppedFeedback
        ? stoppedFeedback.blockedReason
        : uiPresentation.describeSendFailureMessage(
            err,
            uiText("Failed to send queued follow-up.", undefined, undefined, uiLocale),
          );
      if (!providerSubmissionAttempted) await parkUnattemptedItem(queuedFollowUpError);
      setFollowUpQueueByThreadId((existing) => ({
        ...existing,
        [item.threadId]: [
          {
            ...item,
            ...(item.automaticSteerRetry && isIndeterminateTransportError(err)
              ? createQueuedFollowUpFeedback({ code: "delivery-unknown" })
              : (stoppedFeedback ?? {
                  blockedReason: queuedFollowUpError,
                  blockedFeedback: undefined,
                })),
            ...(item.automaticSteerRetry
              ? isIndeterminateTransportError(err)
                ? {
                    dispatchState: "claimed" as const,
                    claimedDispatch: { commandId: commandIdForSend, messageId: messageIdForSend },
                  }
                : {
                    automaticSteerRetry: {
                      ...item.automaticSteerRetry,
                      dispatchFailed: true as const,
                    },
                  }
              : {}),
            ...(!item.automaticSteerRetry && providerSubmissionAttempted
              ? {
                  dispatchState: "claimed" as const,
                  claimedDispatch: { commandId: commandIdForSend, messageId: messageIdForSend },
                }
              : {}),
          },
          ...(existing[item.threadId] ?? EMPTY_FOLLOW_UP_QUEUE),
        ],
      }));
      // The re-inserted queue row carries this explanation, so the chat banner
      // is reserved for failures with their own recovery control. A user
      // cancellation is a parked item, never a banner.
      if (!stoppedBeforeSubmission && sendFailureHasDedicatedControl(queuedFollowUpError)) {
        setThreadError(item.threadId, queuedFollowUpError);
      }
      if (item.automaticSteerRetry) {
        recordFollowUpQueueDebugAttempt(
          "automatic-steer-retry",
          isIndeterminateTransportError(err)
            ? "dispatch-unknown-blocked"
            : "dispatch-failed-blocked",
          {
            threadId: item.threadId,
            itemId: item.id,
          },
        );
      }
    } finally {
      setQueueDispatchInFlight(false);
      if (isVisibleThread) {
        setSendInFlight(false);
      }
      if (!turnStartSucceeded) {
        setQueuedFollowUpPendingDispatch(null, item.threadId);
        if (isVisibleThread) {
          resetLocalDispatch();
        }
      } else if (!isVisibleThread) {
        revokeQueuedFollowUpPreviewUrls(item);
      }
    }
  };
  dispatchFollowUpTurnStartRef.current = dispatchFollowUpTurnStart;

  const dispatchSteerSnapshot = async (
    snapshot: ComposerSendSnapshot,
    options?: { queuedItem?: FollowUpQueueItem; independentAnswer?: boolean },
  ) => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread) return;
    if (
      options?.queuedItem?.dispatchState === "claimed" ||
      (options?.queuedItem?.automaticSteerRetry && options.queuedItem.blockedReason !== null)
    )
      return;
    if (
      !options?.independentAnswer &&
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.queueEditingItemId
    )
      return;
    if (sendInFlightRef.current || queueDispatchInFlightRef.current) return;
    const composerContentAtAdmission = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget);
    // A native steer has no model/account selection: it always reaches the
    // existing session. Priority from a newly selected Claude account must
    // wait in its captured queue snapshot until that account can start.
    const priorityAdmissionSession =
      snapshot.deliveryPriority !== undefined
        ? selectThreadByRef(
            useStore.getState(),
            scopeThreadRef(activeThread.environmentId, activeThread.id),
          )?.session
        : undefined;
    const priorityMatchesSession =
      snapshot.deliveryPriority === undefined ||
      (priorityAdmissionSession?.activeTurnId !== undefined &&
        canSteerPriorityToSession(snapshot, priorityAdmissionSession));
    if (
      snapshot.axiomCommand !== undefined ||
      !activeProviderLiveSteerAvailable ||
      phase !== "running" ||
      !priorityMatchesSession
    ) {
      if (!options?.queuedItem) {
        await enqueueFollowUpSnapshot(snapshot);
      }
      return;
    }

    if (
      shouldBackpressurePendingSteerDispatch(
        Object.keys(pendingSteerDispatchByMessageIdRef.current).length,
      )
    ) {
      // Keep the pending index bounded without discarding its oldest entries.
      // New direct input moves to the visible follow-up shelf; an item already
      // on that shelf stays in place until earlier steers settle.
      if (!options?.queuedItem) {
        await enqueueFollowUpSnapshot(snapshot);
      }
      recordFollowUpQueueDebugAttempt("steer-backpressure", "pending-capacity-reached", {
        threadId: activeThread.id,
        itemId: options?.queuedItem?.id ?? null,
      });
      return;
    }

    setSendInFlight(true);
    // Finish all asynchronous attachment preparation before taking a durable claim.
    // A local account/runtime change is definitely unsubmitted, so it must not
    // become an ambiguous claimed row merely because file reading took time.
    let turnAttachments: OrchestrationUploadChatAttachment[];
    try {
      turnAttachments = await buildAttachmentsForSnapshot(snapshot, routeThreadRef);
    } catch (error) {
      const message = uiPresentation.describeSendFailureMessage(
        error,
        uiText("Failed to prepare the message.", undefined, undefined, uiLocale),
      );
      if (options?.queuedItem) {
        blockFollowUpQueueItem(options.queuedItem.threadId, options.queuedItem.id, message);
      } else {
        setThreadError(activeThread.id, message);
      }
      setSendInFlight(false);
      return;
    }
    const messageIdForSend =
      options?.queuedItem?.automaticSteerRetry?.sourceMessageId ??
      (options?.queuedItem ? MessageId.make(options.queuedItem.id) : newMessageId());
    const commandIdForSend =
      options?.queuedItem && !options.queuedItem.automaticSteerRetry
        ? CommandId.make(options.queuedItem.id)
        : newCommandId();
    const claim: FollowUpQueueClaim | null =
      options?.queuedItem && !options.queuedItem.automaticSteerRetry
        ? {
            environmentId: options.queuedItem.environmentId,
            threadId: options.queuedItem.threadId,
            itemId: options.queuedItem.id,
            messageId: messageIdForSend,
            commandId: commandIdForSend,
          }
        : null;
    if (claim) {
      const saved =
        options?.queuedItem?.dispatchState === undefined
          ? await persistFollowUpQueues(claim.environmentId, {
              [claim.threadId]: [options!.queuedItem!],
            })
          : { ok: true as const };
      if (!saved.ok) {
        blockFollowUpQueueItem(claim.threadId, claim.itemId, saved.error);
        setSendInFlight(false);
        return;
      }
    }
    if (snapshot.deliveryPriority !== undefined) {
      const currentSession = selectThreadByRef(
        useStore.getState(),
        scopeThreadRef(activeThread.environmentId, activeThread.id),
      )?.session;
      if (
        !priorityAdmissionSession ||
        currentSession?.status !== "running" ||
        !canSteerPriorityToSession(snapshot, currentSession, priorityAdmissionSession)
      ) {
        setSendInFlight(false);
        // Existing queued input has not been claimed or removed. Direct input
        // becomes that same immutable queue snapshot, preserving its account
        // and priority while protecting any composer text typed during prep.
        if (!options?.queuedItem) {
          const queued = await enqueueFollowUpSnapshot(snapshot, {
            preserveComposer: true,
            admittedDraft: composerContentAtAdmission,
          });
          if (queued) clearActiveComposerContent(composerContentAtAdmission);
        }
        return;
      }
    }
    // Steer reaches the existing process, not a newly selected account. Bind
    // the admission check to that current session's owner and the canonical
    // chat policy; an unsent composer override is not part of the steer RPC.
    const currentSteerThread = selectThreadByRef(
      useStore.getState(),
      scopeThreadRef(activeThread.environmentId, activeThread.id),
    );
    const currentSteerSession = currentSteerThread?.session;
    const expectedGeminiInteractionMode = chatInteractionModeForServer(
      activeThread.environmentId,
      snapshot.provider,
    );
    if (
      !canSteerMuseToThread(snapshot, activeThread.session, currentSteerThread) ||
      ((snapshot.provider === "gemini" || currentSteerSession?.provider === "gemini") &&
        (snapshot.provider !== "gemini" ||
          currentSteerSession?.provider !== "gemini" ||
          currentSteerSession.status !== "running" ||
          currentSteerSession.providerInstanceId !== snapshot.modelSelection.instanceId ||
          currentSteerThread?.runtimeMode !== snapshot.runtimeMode ||
          (currentSteerThread.interactionMode !== expectedGeminiInteractionMode &&
            !(
              expectedGeminiInteractionMode === DEFAULT_PROVIDER_INTERACTION_MODE &&
              currentSteerThread.interactionMode === "gemini-bypass"
            )) ||
          currentSteerThread.modelSelection.model !== snapshot.modelSelection.model))
    ) {
      // A steer inherits the existing native policy. Preserve any different
      // composer choice as an immutable follow-up for an idle turn.
      setSendInFlight(false);
      if (!options?.queuedItem) {
        const queued = await enqueueFollowUpSnapshot(snapshot, {
          preserveComposer: true,
          admittedDraft: composerContentAtAdmission,
        });
        if (queued) clearActiveComposerContent(composerContentAtAdmission);
      }
      return;
    }
    if (claim) {
      const claimed = queuePersistence.claim(claim, options!.queuedItem!);
      if (!claimed.ok) {
        blockFollowUpQueueItem(claim.threadId, claim.itemId, claimed.error);
        setSendInFlight(false);
        return;
      }
    }
    // Sending a saved queue row creates its transcript position now, just like
    // a direct steer; its original queue timestamp is not a send timestamp.
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = outgoingTextForSnapshot(snapshot);
    const optimisticAttachments = optimisticAttachmentsForSnapshot(snapshot);
    // A retry can deliberately reuse the original bubble. Retire its previous
    // receipt before allowing the new attempt to become visible.
    updateSteerReceipt(activeThread.id, messageIdForSend, null);
    updatePendingSteerDispatches((current) => {
      const next = {
        ...current,
        [String(messageIdForSend)]: {
          environmentId: activeThread.environmentId,
          threadId: activeThread.id,
          messageId: messageIdForSend,
          commandId: commandIdForSend,
          requiresIntentSequence: options?.queuedItem?.automaticSteerRetry != null,
          turnId:
            currentSteerSession?.activeTurnId ?? currentSteerThread?.latestTurn?.turnId ?? null,
          turnStartedAt:
            currentSteerThread?.latestTurn &&
            currentSteerThread.latestTurn.turnId === currentSteerSession?.activeTurnId
              ? currentSteerThread.latestTurn.startedAt
              : null,
          // The latest completed turn can be a useful presentation fallback,
          // but it was not the active target of a steer admitted as a new start.
          claudeActiveTurnId:
            currentSteerSession?.provider === "claudeAgent"
              ? (currentSteerSession.activeTurnId ?? null)
              : null,
          providerInstanceId: currentSteerSession?.providerInstanceId ?? null,
          subagentRuntimeId: currentSteerSession?.subagentRuntimeId ?? null,
          snapshot,
          dispatchedAt: messageCreatedAt,
          intentSequence: null,
        },
      };
      return next;
    });

    if (options?.queuedItem) {
      removeFollowUpQueueItem(options.queuedItem.threadId, options.queuedItem.id, false);
    }

    pinTimelineToEndForLocalMessage();
    setOptimisticUserMessages((existing) => [
      ...existing,
      {
        id: messageIdForSend,
        role: "user",
        text: outgoingMessageText,
        ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
        createdAt: messageCreatedAt,
        streaming: false,
      },
    ]);

    try {
      // All reads completed before the final admission and durable claim;
      // no await can interleave an account edit before command dispatch.
      const receipt = await api.orchestration.dispatchCommand({
        type: "thread.turn.steer",
        ...(snapshot.astreaContentScope ? { astreaContentScope: snapshot.astreaContentScope } : {}),
        commandId: commandIdForSend,
        ...(snapshot.axiomCommand !== undefined ? { axiomCommand: snapshot.axiomCommand } : {}),
        ...(snapshot.axiomWebEnabled !== undefined
          ? { axiomWebEnabled: snapshot.axiomWebEnabled }
          : {}),
        ...(snapshot.axiomMcpRevision !== undefined
          ? { axiomMcpRevision: snapshot.axiomMcpRevision }
          : {}),
        threadId: activeThread.id,
        ...(snapshot.deliveryPriority !== undefined
          ? {
              deliveryPriority: snapshot.deliveryPriority,
              expectedPrioritySession: {
                providerInstanceId: snapshot.modelSelection.instanceId,
                subagentRuntimeId: priorityAdmissionSession?.subagentRuntimeId
                  ? SubagentRuntimeId.make(priorityAdmissionSession.subagentRuntimeId)
                  : null,
                activeTurnId: priorityAdmissionSession!.activeTurnId!,
              },
            }
          : {}),
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          attachments: turnAttachments,
        },
        createdAt: messageCreatedAt,
      });
      if (claim) {
        const settled = queuePersistence.settleClaim(claim);
        if (!settled.ok)
          toastManager.add({
            type: "error",
            title: uiText(
              "Message accepted, but queue cleanup failed",
              undefined,
              undefined,
              uiLocale,
            ),
            description: settled.error,
          });
      }
      updatePendingSteerDispatches((current) => {
        const pending = current[String(messageIdForSend)];
        if (pending?.commandId !== commandIdForSend) {
          return current;
        }
        return {
          ...current,
          [String(messageIdForSend)]: { ...pending, intentSequence: receipt.sequence },
        };
      });
      setThreadError(activeThread.id, null);
      if (!options?.queuedItem) {
        clearActiveComposerContent(composerContentAtAdmission);
      }
    } catch (err) {
      if (!options?.queuedItem && isIndeterminateTransportError(err)) {
        // wsRpcClient already exhausted its bounded exact-command reconnect
        // recovery. This is unknown delivery, not proof that the provider
        // rejected it. Keep the exact pending row and optimistic input until
        // its own durable receipt/processing/failure arrives; restoring the
        // composer would invite a different command that duplicates delivery.
        // Exact processing/recovery can retire the unique-message pending row
        // before this late transport outcome. Consuming the admitted payload
        // must not depend on that row still existing. The consumer compares
        // immutable content references and editor ownership, preserving any
        // newer or reopened draft instead of making submitted input sendable.
        clearActiveComposerContent(composerContentAtAdmission);
        return;
      }
      if (
        pendingSteerDispatchByMessageIdRef.current[String(messageIdForSend)]?.commandId !==
        commandIdForSend
      )
        return;
      removePendingSteerDispatch(messageIdForSend);
      setOptimisticUserMessages((existing) => {
        const removed = existing.filter((message) => message.id === messageIdForSend);
        for (const message of removed) {
          revokeUserMessagePreviewUrls(message);
        }
        return existing.filter((message) => message.id !== messageIdForSend);
      });
      if (options?.queuedItem) {
        setFollowUpQueueByThreadId((existing) => ({
          ...existing,
          [options.queuedItem!.threadId]: [
            {
              ...options.queuedItem!,
              // The RPC layer already exhausts its exact-command reconnect
              // recovery before rejecting. Re-admitting this unchanged row
              // on every render would create new command IDs indefinitely.
              // Preserve the durable source message and require explicit retry.
              ...(options.queuedItem!.automaticSteerRetry
                ? isIndeterminateTransportError(err)
                  ? {
                      dispatchState: "claimed" as const,
                      claimedDispatch: { commandId: commandIdForSend, messageId: messageIdForSend },
                      ...createQueuedFollowUpFeedback({ code: "delivery-unknown" }),
                    }
                  : {
                      ...createQueuedFollowUpFeedback({ code: "delivery-paused" }),
                      automaticSteerRetry: {
                        ...options.queuedItem!.automaticSteerRetry,
                        dispatchFailed: true as const,
                      },
                    }
                : {}),
              ...(claim
                ? {
                    dispatchState: "claimed" as const,
                    claimedDispatch: { commandId: claim.commandId, messageId: claim.messageId },
                    ...createQueuedFollowUpFeedback({ code: "delivery-unknown" }),
                  }
                : {}),
            },
            ...(existing[options.queuedItem!.threadId] ?? EMPTY_FOLLOW_UP_QUEUE),
          ],
        }));
        if (options.queuedItem.automaticSteerRetry) {
          recordFollowUpQueueDebugAttempt(
            "automatic-steer-retry",
            isIndeterminateTransportError(err)
              ? "dispatch-unknown-blocked"
              : "dispatch-failed-blocked",
            {
              threadId: options.queuedItem.threadId,
              itemId: options.queuedItem.id,
            },
          );
        }
      } else if (promptRef.current.length === 0 && composerImagesRef.current.length === 0) {
        restoreComposerSnapshotForRetry(snapshot);
      }
      const steerFailure = uiPresentation.describeSendFailureMessage(
        err,
        uiText("Failed to steer turn.", undefined, undefined, uiLocale),
      );
      // A queue row that came back blocked already explains itself; repeating
      // it in the chat banner only adds a second, distant copy. A specific
      // Cafe-authored reason is not in the row's fixed copy, so it still shows.
      const queueRowExplains =
        options?.queuedItem !== undefined &&
        (options.queuedItem.automaticSteerRetry !== undefined || claim !== null) &&
        !(err instanceof LocalChatActionError);
      if (!queueRowExplains || sendFailureHasDedicatedControl(steerFailure)) {
        setThreadError(activeThread.id, steerFailure);
      }
    } finally {
      setSendInFlight(false);
    }
  };
  dispatchQueuedSteerRetryRef.current = (item) => dispatchSteerSnapshot(item, { queuedItem: item });

  useEffect(() => {
    if (!canSteerFollowUpQueue || !activeThread) {
      return;
    }
    // A queued retry is automatic, so it cannot clear or race the user's Stop
    // barrier. Explicit send actions remain the only renderer path that clears it.
    if (manualStopBarrierByThreadIdRef.current[activeThread.id] !== undefined) return;

    const firstItem = followUpQueueByThreadIdRef.current[activeThread.id]?.[0] ?? null;
    if (firstItem === null || !isAutomaticSteerRetryItem(firstItem)) {
      return;
    }

    const retryBlocker = resolveAutomaticSteerRetryBlocker({
      item: firstItem,
      thread: activeThread,
      phase: followUpQueuePhase,
    });
    if (retryBlocker !== null) {
      recordFollowUpQueueDebugAttempt("automatic-steer-retry", retryBlocker, {
        threadId: firstItem.threadId,
        itemId: firstItem.id,
      });
      return;
    }

    const dispatchQueuedSteerRetry = dispatchQueuedSteerRetryRef.current;
    if (dispatchQueuedSteerRetry === null) {
      recordFollowUpQueueDebugAttempt("automatic-steer-retry", "dispatch-ref-missing", {
        threadId: firstItem.threadId,
        itemId: firstItem.id,
      });
      return;
    }

    recordFollowUpQueueDebugAttempt("automatic-steer-retry", "dispatch-started", {
      threadId: firstItem.threadId,
      itemId: firstItem.id,
    });
    void dispatchQueuedSteerRetry(firstItem);
  }, [
    activeThread,
    canSteerFollowUpQueue,
    followUpQueueByThreadId,
    followUpQueuePhase,
    recordFollowUpQueueDebugAttempt,
    followUpQueueByThreadIdRef,
    manualStopBarrierByThreadIdRef,
  ]);

  /**
   * Replace complete `[sec:VALUE]` markers with server-owned references before
   * any optimistic insertion, queue persistence or dispatch. Scoped to the
   * exact captured environment/thread, send intent and attachments. Changes
   * while preparation is pending abandon this attempt and keep the latest draft.
   * Unsupported providers and incomplete markers block the send in place and
   * leave text and attachments untouched.
   */
  const prepareSnapshotCafeSecrets = async (
    snapshot: ComposerSendSnapshot,
    mode: "composer" | "resend" = "composer",
  ): Promise<ComposerSendSnapshot | null> => {
    if (snapshot.provider === "axiom") {
      const before = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (
        !before?.nativeContentScope ||
        before.nativeContentScope !== snapshot.astreaContentScope ||
        before.nativeInstanceId !== snapshot.modelSelection.instanceId ||
        !(await flushAstreaDraft(composerDraftTarget)) ||
        !sameComposerContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          before,
        ) ||
        currentRouteThreadKeyRef.current !== routeThreadKey
      )
        return null;
    }
    if (!needsCafeSecretAdmission(snapshot.promptText)) return snapshot;
    if (!activeThread || sendInFlightRef.current) return null;
    const capturedThreadKey = routeThreadKey;
    const capturedThreadId = activeThread.id;
    const capturedTarget = composerDraftTarget;
    const rawPrompt = snapshot.promptText;
    const capturedApi = readEnvironmentApi(environmentId)?.threadSecrets;
    // Read store policy directly on both sides of the await. The callback's
    // React runtime/interaction closures may belong to an older render, and
    // picker/attachment updates can reach the store before its handle commits.
    const readPreparationState = () => {
      const draftStore = useComposerDraftStore.getState();
      const draft = draftStore.getComposerDraft(capturedTarget);
      const thread =
        (routeKind === "server" ? selectThreadByRef(useStore.getState(), routeThreadRef) : null) ??
        (draftId
          ? draftStore.getDraftSession(draftId)
          : draftStore.getDraftSessionByRef(routeThreadRef));
      const context = composerRef.current?.getSendContext();
      if (!thread || !context) return null;
      return {
        context,
        draft,
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: chatInteractionModeForServer(environmentId, context.selectedProvider),
        // Only finite send policy is compared here; never serialize prompt or
        // attachment values into an intent key. Include both handle options
        // and current draft/canonical policy so uncommitted changes also fence.
        intent: JSON.stringify([
          context.selectedProvider,
          context.selectedModel,
          context.selectedModelSelection,
          context.selectedModelOptionsForDispatch,
          context.selectedPromptEffort,
          context.subagentLimits,
          // Object fields preserve omitted vs explicit reset across JSON
          // serialization. Array slots alone would collapse both to null.
          {
            window: context.codexContextWindowOverride,
            postTurn: context.codexPostTurnPercent,
          },
          context.deliveryPriority,
          context.axiomWebEnabled,
          context.axiomCommand,
          context.axiomMcpRevision,
          draft?.activeProvider,
          draft?.modelSelectionByProvider,
          draft?.subagentLimits,
          {
            window: draft?.codexContextWindowOverride,
            postTurn: draft?.codexPostTurnPercent,
          },
          "modelSelection" in thread
            ? {
                window: thread.codexContextWindowOverride,
                postTurn: thread.codexPostTurnPercent,
              }
            : undefined,
          "modelSelection" in thread ? thread.modelSelection : undefined,
          thread.runtimeMode,
          thread.interactionMode,
        ]),
      };
    };
    const captured = readPreparationState();
    if (
      !captured ||
      captured.context.selectedProvider !== snapshot.provider ||
      captured.context.selectedModel !== snapshot.model ||
      JSON.stringify(captured.context.selectedModelSelection) !==
        JSON.stringify(snapshot.modelSelection) ||
      captured.runtimeMode !== snapshot.runtimeMode ||
      captured.interactionMode !== snapshot.interactionMode
    )
      return null;
    sendInFlightRef.current = true;
    let result: CafeSecretPreparation;
    try {
      result = await prepareCafeSecretsForSend({
        environmentId,
        threadId: capturedThreadId,
        instanceId: snapshot.modelSelection.instanceId,
        driver: snapshot.provider,
        text: rawPrompt,
      });
    } finally {
      sendInFlightRef.current = false;
    }
    if (!chatViewMountedRef.current || currentRouteThreadKeyRef.current !== capturedThreadKey)
      return null;
    const current = readPreparationState();
    if (
      !current ||
      readEnvironmentApi(environmentId)?.threadSecrets !== capturedApi ||
      current.intent !== captured.intent ||
      current.runtimeMode !== captured.runtimeMode ||
      current.interactionMode !== captured.interactionMode ||
      current.draft?.images !== captured.draft?.images ||
      current.draft?.files !== captured.draft?.files ||
      current.draft?.queueEditingItemId !== captured.draft?.queueEditingItemId ||
      current.context.images.length !== captured.context.images.length ||
      current.context.images.some((image, index) => image !== captured.context.images[index]) ||
      current.context.files.length !== captured.context.files.length ||
      current.context.files.some((file, index) => file !== captured.context.files[index])
    )
      return null;
    if (mode === "resend") {
      // Stored message text never touches the composer. Its references are
      // revalidated against this exact chat before any optimistic copy.
      if (result.ok) return { ...snapshot, promptText: result.text };
      setThreadError(
        capturedThreadId,
        result.issue === "unsupported"
          ? uiText(
              "Cafe Secrets are not supported by the current provider. If this is literal text, escape it with a backslash: \\[sec:VALUE].",
              undefined,
              undefined,
              uiLocale,
            )
          : uiText(
              "A Cafe Secret in this message could not be prepared or is no longer available in this chat, so the message was not sent. If this is literal text, escape it with a backslash.",
              undefined,
              undefined,
              uiLocale,
            ),
      );
      return null;
    }
    if ((current.draft?.prompt ?? "") !== rawPrompt || current.context.prompt !== rawPrompt)
      return null;
    if (!result.ok) {
      composerRef.current?.reportCafeSecretIssue(result.issue, rawPrompt);
      return null;
    }
    // Keep the editor on the prepared references so a later retry, queue edit
    // or failure restore reuses the same stored secrets instead of raw text.
    if (result.text !== rawPrompt) {
      useComposerDraftStore.getState().setPrompt(capturedTarget, result.text);
      promptRef.current = result.text;
      composerRef.current?.resetCursorState({ prompt: result.text });
    }
    return { ...snapshot, promptText: result.text };
  };

  const onSend = async (
    e?: { preventDefault: () => void },
    resend?: {
      snapshot: ComposerSendSnapshot;
      isCurrent: () => boolean;
      onAdmitted: () => void;
      /** Delivery attempts already spent on this content. */
      previousAttempts: number;
      /** A local unsent row this retry replaces in place. */
      replacesMessageId?: MessageId;
    },
  ) => {
    e?.preventDefault();
    if (useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.queueEditingItemId)
      return;
    const api = readEnvironmentApi(environmentId);
    if (
      !api ||
      !activeThread ||
      isSendBusy ||
      isComposerConnecting ||
      activeEnvironmentUnavailable ||
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current
    )
      return;
    if (activePendingUserInput?.interaction) return;
    if (activePendingProgress) {
      onAdvanceActivePendingUserInput();
      return;
    }
    // Control-only commands do not request a new numeric process policy. Keep
    // /compact and goal inspection/editing available while a pending override
    // needs Reset; ordinary sends are admitted below before any dispatch.
    const composerSnapshot = resend?.snapshot ?? readComposerSnapshotForDispatch();
    if (!composerSnapshot) return;
    const unconfirmedAtSubmit = unconfirmedEnqueueRef.current;
    // Fresh input and stored-message resends both pass secret admission:
    // escapes are retained verbatim; references are revalidated per chat.
    const snapshot = await prepareSnapshotCafeSecrets(
      composerSnapshot,
      resend ? "resend" : "composer",
    );
    // A matching projection may have consumed the old draft while secret
    // references were being checked. This gesture cannot become a fresh send.
    if (!snapshot || (!resend && unconfirmedEnqueueRef.current !== unconfirmedAtSubmit)) return;
    const {
      images: composerImages,
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      modelSelection: ctxSelectedModelSelection,
    } = snapshot;
    if (resend) {
      const attachmentIssue = validateComposerAttachmentsForProvider({
        provider: ctxSelectedProvider,
        images: composerImages,
        files: snapshot.files,
        locale: uiLocale,
      });
      if (attachmentIssue) {
        setThreadError(activeThread.id, attachmentIssue);
        return;
      }
    }
    const promptForSend = snapshot.promptText;
    const { trimmedPrompt: trimmed, hasSendableContent } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length,
      fileCount: snapshot.files.length,
    });
    const compactionCommand = resend
      ? null
      : parseComposerCompactionCommand(ctxSelectedProvider, trimmed);
    if (compactionCommand !== null) {
      const issue =
        compactionCommand === "invalid-arguments"
          ? uiText(
              "Use /compact on its own, without additional instructions.",
              undefined,
              undefined,
              uiLocale,
            )
          : composerImages.length || snapshot.files.length
            ? uiText("Remove attachments before running /compact.", undefined, undefined, uiLocale)
            : followUpQueuePhase === "running" || followUpQueuePhase === "connecting"
              ? uiText(
                  "Wait for the current turn to finish before compacting.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : followUpQueuePhase === "disconnected"
                ? uiText(
                    "Resume this conversation before running /compact.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : !activeThread.session ||
                    activeThread.session.providerInstanceId !== ctxSelectedModelSelection.instanceId
                  ? uiText(
                      "Start a conversation with the selected provider before compacting.",
                      undefined,
                      undefined,
                      uiLocale,
                    )
                  : null;
      if (issue) {
        setThreadError(activeThread.id, issue);
        return;
      }
    }
    // Gemini's advertised /compact uses a normal foreground ACP request.
    // Apply the same idle and attachment guards but keep the actual reply.
    if (compactionCommand !== null && ctxSelectedProvider !== "gemini") {
      sendInFlightRef.current = true;
      const commandId = newCommandId();
      const createdAt = new Date().toISOString();
      try {
        await api.orchestration.dispatchCommand({
          type: "thread.compact",
          commandId,
          threadId: activeThread.id,
          providerInstanceId: ctxSelectedModelSelection.instanceId,
          createdAt,
        });
        // Do not erase text or attachments added while the request was pending.
        const current = readComposerSnapshotForDispatch();
        if (
          current?.promptText === promptForSend &&
          current.images.length === 0 &&
          current.files.length === 0
        ) {
          promptRef.current = "";
          clearComposerDraftContent(composerDraftTarget);
          composerRef.current?.resetCursorState();
        }
        scheduleComposerFocus();
      } catch (cause) {
        setThreadError(
          activeThread.id,
          describeSendFailureMessage(
            cause,
            uiText("Compaction could not be requested.", undefined, undefined, uiLocale),
          ),
        );
      } finally {
        sendInFlightRef.current = false;
      }
      return;
    }
    const standaloneGoalCommand =
      !resend && composerImages.length === 0 && snapshot.files.length === 0 && goalControlsSupported
        ? parseStandaloneComposerGoalCommand(trimmed)
        : null;
    if (standaloneGoalCommand !== null) {
      // Capture the scoped, prepared command before the first goal RPC. The
      // user can keep typing or reopen the chat during the round trip.
      const goalDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (
        !goalDraft ||
        goalDraft.prompt !== promptForSend ||
        goalDraft.images.length ||
        goalDraft.files.length ||
        goalDraft.queueEditingItemId
      )
        return;
      if (standaloneGoalCommand.action === "set" || standaloneGoalCommand.action === "resume") {
        updateManualStopBarrier(activeThread.id, null);
      }
      try {
        const goal = activeThread.goal ?? null;
        switch (standaloneGoalCommand.action) {
          case "show":
            openThreadGoalDialog();
            break;
          case "edit":
            openThreadGoalDialog({ mode: "edit" });
            break;
          case "set":
            if (goal === null) {
              await setThreadGoal({
                objective: standaloneGoalCommand.objective,
                status: "active",
                tokenBudget: null,
              });
            } else if (goal.status === "complete") {
              await setThreadGoal({
                objective: standaloneGoalCommand.objective,
                replaceExisting: true,
              });
            } else {
              openThreadGoalDialog({
                mode: "replace",
                seedObjective: standaloneGoalCommand.objective,
                confirmReplacement: true,
              });
            }
            break;
          case "pause":
            if (goal === null) {
              openThreadGoalDialog({ mode: "edit" });
            } else {
              await setThreadGoal({ status: "paused" });
            }
            break;
          case "resume":
            if (goal === null) {
              openThreadGoalDialog({ mode: "edit" });
            } else {
              await setThreadGoal({ status: "active" });
            }
            break;
          case "clear":
            if (goal !== null) {
              await clearThreadGoal();
            }
            break;
        }
      } catch (cause) {
        setThreadError(
          activeThread.id,
          describeSendFailureMessage(
            cause,
            uiText("The goal command could not be queued.", undefined, undefined, uiLocale),
          ),
        );
        return;
      }
      // Even replacing the command with the same text is a new editable
      // generation. Never reset a different pane's cursor on late completion.
      if (useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) === goalDraft) {
        clearActiveComposerContent(goalDraft);
      }
      return;
    }
    // Sending new user intent explicitly releases a prior Stop barrier. The
    // queue watchdog itself never clears this state.
    updateManualStopBarrier(activeThread.id, null);
    const delivery = decideFollowUpDelivery({
      phase: followUpQueuePhase,
      // A fresh send for a different account must reach the backend now,
      // even while the previous account is working. Retries keep their receipt.
      explicitAccountSwitch:
        !resend &&
        snapshot.axiomCommand === undefined &&
        activeThread.session?.providerInstanceId != null &&
        activeThread.session.providerInstanceId !== snapshot.modelSelection.instanceId,
      requestedSteer: snapshot.deliveryPriority !== undefined,
      liveSteerSupported:
        snapshot.axiomCommand === undefined &&
        activeProviderLiveSteerAvailable &&
        canSteerPriorityToSession(snapshot, activeThread.session),
    });
    if (resend && delivery !== "send") return;
    // A retry remains an enqueue even if the root settled during reconnect.
    // Running it as a new turn or steer would bypass the original receipt.
    if (
      delivery === "queue" ||
      (!resend && unconfirmedEnqueueRef.current?.command.promptText === snapshot.promptText)
    ) {
      if (!hasSendableContent) return;
      keepSendingTabOpen();
      pinTimelineToEndForLocalMessage();
      await enqueueFollowUpSnapshot(snapshot);
      return;
    }
    if (delivery === "steer") {
      if (hasSendableContent) keepSendingTabOpen();
      await dispatchSteerSnapshot(snapshot);
      return;
    }
    if (!hasSendableContent) return;
    if (activeThread.projectId !== null && !activeProject) return;
    if (activeThread.projectId === null && !supportsStandaloneChats(activeThread.environmentId)) {
      setThreadError(
        activeThread.id,
        uiText(
          "Update the server to send messages in standalone chats.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    const threadIdForSend = activeThread.id;
    // Everything below may settle after a route transition. Capture the exact
    // environment/thread and composer target that owned this attempt instead
    // of consulting the then-current ChatView props from asynchronous cleanup.
    const sendAttemptThreadRef = routeThreadRef;
    const sendAttemptThreadKey = routeThreadKey;
    const sendAttemptComposerDraftTarget = composerDraftTarget;
    const nativeDraftAtSend =
      !resend && snapshot.astreaContentScope
        ? useComposerDraftStore.getState().getComposerDraft(sendAttemptComposerDraftTarget)
        : null;
    const isFirstMessage = !isServerThread || activeThread.messages.length === 0;

    // Another pane may have consumed the row while secret references were
    // being revalidated. Claim before retiring the original or creating a copy.
    if (
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current ||
      (resend && !resend.isCurrent())
    )
      return;
    if (directOwner.retired) return;
    const reservation = directRegistry.reserve(
      routeThreadRef,
      composerImages.reduce((sum, image) => sum + image.sizeBytes, 0),
      outboxRef.current.rows.find((row) => row.message.id === resend?.replacesMessageId)
        ?.reservation,
    );
    if (!reservation) {
      setThreadError(
        activeThread.id,
        uiText(
          "Resolve unsent messages before sending more. Your draft is still here.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    keepSendingTabOpen();
    setSendInFlight(true);
    beginLocalDispatch();

    const composerImagesSnapshot = [...composerImages];
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = outgoingTextForSnapshot(snapshot);
    const optimisticAttachments = optimisticAttachmentsForSnapshot(snapshot);
    pinTimelineToEndForLocalMessage();

    setOptimisticOwner(sendAttemptThreadKey);
    setOptimisticUserMessages((existing) => {
      const ownsExistingMessages = optimisticOwner === sendAttemptThreadKey;
      if (!ownsExistingMessages) {
        for (const message of existing) {
          revokeUserMessagePreviewUrls(message);
        }
      }
      return [
        ...(ownsExistingMessages ? existing : []),
        {
          id: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
          createdAt: messageCreatedAt,
          streaming: false,
          ...(resend ? { sendRetrying: true, sendAttempts: resend.previousAttempts + 1 } : {}),
        },
      ];
    });
    if (resend?.replacesMessageId !== undefined) {
      removeLocalUnsentRow(resend.replacesMessageId);
    }

    resend?.onAdmitted();
    setThreadError(threadIdForSend, null);
    if (!resend && !nativeDraftAtSend) {
      promptRef.current = "";
      clearComposerDraftContent(sendAttemptComposerDraftTarget);
      composerRef.current?.resetCursorState();
      scheduleComposerFocus();
    }

    let turnStartSucceeded = false;
    let turnSubmitted = false;
    const settleNativeSubmission = nativeDraftAtSend
      ? beginAstreaSubmission(sendAttemptComposerDraftTarget)
      : undefined;
    const consumeNativeDraft = async () => {
      if (!nativeDraftAtSend) return;
      clearActiveComposerContent(nativeDraftAtSend);
      if (!(await settleNativeSubmission?.(true))) {
        setThreadError(
          threadIdForSend,
          uiText(
            "AstreaAI could not sync this draft. Keep this page open and retry.",
            undefined,
            undefined,
            uiLocale,
          ),
          sendAttemptThreadRef,
        );
      }
    };
    const turnInteractionMode = chatInteractionModeForServer(
      activeThread.environmentId,
      ctxSelectedProvider,
    );
    await (async () => {
      let firstComposerImageName: string | null = null;
      if (composerImagesSnapshot.length > 0) {
        const firstComposerImage = composerImagesSnapshot[0];
        if (firstComposerImage) {
          firstComposerImageName = firstComposerImage.name;
        }
      }
      let titleSeed = trimmed;
      if (!titleSeed) {
        if (firstComposerImageName) {
          titleSeed = uiText(
            "Image: {name}",
            { name: firstComposerImageName },
            undefined,
            uiLocale,
          );
        } else if (snapshot.files[0]) {
          titleSeed = uiText("File: {name}", { name: snapshot.files[0].name }, undefined, uiLocale);
        } else {
          titleSeed = uiText("New chat", undefined, undefined, uiLocale);
        }
      }
      const title = truncate(titleSeed);
      const threadCreateModelSelection = createModelSelection(
        ctxSelectedModelSelection.instanceId,
        ctxSelectedModel || activeProject?.defaultModelSelection?.model || DEFAULT_MODEL,
        ctxSelectedModelSelection.options,
      );

      // Attach a rejection handler before awaiting any metadata RPC. A local
      // read failure is definitely unsent even when the network is also down.
      const turnAttachments = await buildAttachmentsForSnapshot(snapshot, sendAttemptThreadRef);
      // Auto-title from first message
      if (isFirstMessage && isServerThread) {
        await api.orchestration.dispatchCommand({
          type: "thread.meta.update",
          commandId: newCommandId(),
          threadId: threadIdForSend,
          title,
        });
      }

      if (isServerThread) {
        await persistThreadSettingsForNextTurn({
          thread: activeThread,
          threadId: threadIdForSend,
          createdAt: messageCreatedAt,
          ...(ctxSelectedModel ? { modelSelection: ctxSelectedModelSelection } : {}),
          interactionMode: turnInteractionMode,
        });
      }

      const bootstrap = isLocalDraftThread
        ? {
            createThread: {
              projectId: activeThread.projectId,
              title,
              modelSelection: threadCreateModelSelection,
              runtimeMode,
              interactionMode: turnInteractionMode,
              ...(snapshot.subagentLimits !== undefined
                ? { subagentLimits: snapshot.subagentLimits }
                : {}),
              ...(snapshot.codexContextWindowOverride !== undefined
                ? { codexContextWindowOverride: snapshot.codexContextWindowOverride }
                : {}),
              ...(snapshot.codexPostTurnPercent !== undefined
                ? { codexPostTurnPercent: snapshot.codexPostTurnPercent }
                : {}),
              branch: activeThread.projectId === null ? null : (activeThread.branch ?? null),
              worktreePath: activeThread.projectId === null ? null : activeThread.worktreePath,
              createdAt: activeThread.createdAt,
            },
          }
        : undefined;
      if (resend && !resend.isCurrent())
        throw new LocalChatActionError(
          uiText(
            "The chat changed before the message could be resent.",
            undefined,
            undefined,
            uiLocale,
          ),
        );
      if (directOwner.retired) return;
      beginLocalDispatch();
      turnSubmitted = true;
      await api.orchestration.dispatchCommand({
        type: "thread.turn.start",
        ...(snapshot.astreaContentScope ? { astreaContentScope: snapshot.astreaContentScope } : {}),
        commandId: newCommandId(),
        threadId: threadIdForSend,
        ...(snapshot.axiomCommand !== undefined ? { axiomCommand: snapshot.axiomCommand } : {}),
        ...(snapshot.axiomWebEnabled !== undefined
          ? { axiomWebEnabled: snapshot.axiomWebEnabled }
          : {}),
        ...(snapshot.axiomMcpRevision !== undefined
          ? { axiomMcpRevision: snapshot.axiomMcpRevision }
          : {}),
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          attachments: turnAttachments,
        },
        modelSelection: ctxSelectedModelSelection,
        titleSeed: title,
        ...(snapshot.deliveryPriority !== undefined
          ? { deliveryPriority: snapshot.deliveryPriority }
          : {}),
        ...(snapshot.subagentLimits !== undefined
          ? { subagentLimits: snapshot.subagentLimits }
          : {}),
        // A local draft can retain a latent Codex choice after switching
        // drivers. Its bootstrap preserves that chat metadata, but a turn
        // replacement must never send this Codex-only policy to another driver.
        ...(snapshot.provider === "codex" && snapshot.codexContextWindowOverride !== undefined
          ? { codexContextWindowOverride: snapshot.codexContextWindowOverride }
          : {}),
        ...(snapshot.provider === "codex" && snapshot.codexPostTurnPercent !== undefined
          ? { codexPostTurnPercent: snapshot.codexPostTurnPercent }
          : {}),
        runtimeMode,
        interactionMode: turnInteractionMode,
        ...(bootstrap ? { bootstrap } : {}),
        createdAt: messageCreatedAt,
      });

      await consumeNativeDraft();
      // The server admitted this attempt: a retried row is no longer "Sending".
      if (resend) {
        setOptimisticUserMessages((existing) =>
          existing.some((message) => message.id === messageIdForSend && message.sendRetrying)
            ? existing.map((message) => {
                if (message.id !== messageIdForSend) return message;
                const { sendRetrying: _admitted, ...admitted } = message;
                return admitted;
              })
            : existing,
        );
      }
      setThreadError(threadIdForSend, null, sendAttemptThreadRef);
      if (isServerThread) {
        const latestSessionInstanceId =
          selectThreadByRef(useStore.getState(), sendAttemptThreadRef)?.session
            ?.providerInstanceId ?? null;
        if (
          canReconcileComposerModelSelectionWithSession({
            sessionInstanceId: latestSessionInstanceId,
            targetInstanceId: ctxSelectedModelSelection.instanceId,
          })
        ) {
          useComposerDraftStore
            .getState()
            .reconcileServerModelSelection(sendAttemptThreadRef, ctxSelectedModelSelection);
        }
      }
      turnStartSucceeded = true;
    })().catch(async (err: unknown) => {
      // A failure while preparing settings or files precedes turn submission.
      // Only a lost turn-start response makes delivery itself uncertain.
      const uncertain = turnSubmitted && isIndeterminateTransportError(err);
      const canonical = selectThreadByRef(useStore.getState(), sendAttemptThreadRef);
      if (
        canonical?.messages.some(
          (message) => message.role === "user" && message.id === messageIdForSend,
        )
      ) {
        await consumeNativeDraft();
        // The original message already reached the journal. The normal
        // optimistic-preview handoff owns cleanup, with no local retry row.
        return;
      }
      await settleNativeSubmission?.(false);
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageIdForSend),
      );
      if (nativeDraftAtSend && !uncertain) {
        // The editor still owns an unsent native draft. A second outbox copy
        // would offer two independent retries of one failed submission.
        setThreadError(
          threadIdForSend,
          uiText("Failed to send message.", undefined, undefined, uiLocale),
          sendAttemptThreadRef,
        );
        return;
      }
      // Never consult the currently visible composer or use an optimistic
      // React render as a receipt. Even a synchronous rejection, or one that
      // arrives after this pane unmounts, belongs to the exact attempt owner.
      const current = outboxRef.current;
      if (directOwner.retired) return;
      const retained = {
        ...snapshot,
        images: composerImagesSnapshot.map(cloneComposerImageForRetry),
      };
      const reason =
        !uncertain && err instanceof LocalChatActionError && err.message.trim().length > 0
          ? err.message.trim()
          : describePolicyDenial(err, uiLocale);
      const message: ChatMessage = {
        id: messageIdForSend,
        role: "user",
        text: outgoingMessageText,
        createdAt: messageCreatedAt,
        streaming: false,
        ...(uncertain ? { sendUncertain: true } : { sendFailed: true }),
        ...(reason !== undefined ? { sendFailureReason: reason } : {}),
        sendAttempts: (resend?.previousAttempts ?? 0) + 1,
        attachments: optimisticAttachmentsForSnapshot(retained),
      };
      reservation.settled();
      setOutbox({
        rows: [...current.rows, { reservation, message, snapshot: retained }],
      });
      // In-flight previews are separate from the outbox copies, and may
      // already have been released on navigation.
      for (const image of composerImagesSnapshot) revokeBlobPreviewUrl(image.previewUrl);

      // Ordinary errors live on the row. Only dedicated recovery actions need
      // a banner as well, even if a different tab is currently visible.
      const sendFailureMessage = uiPresentation.describeSendFailureMessage(
        err,
        uiText("Failed to send message.", undefined, undefined, uiLocale),
      );
      if (sendFailureHasDedicatedControl(sendFailureMessage)) {
        setThreadError(threadIdForSend, sendFailureMessage, sendAttemptThreadRef);
      }
    });
    if (!turnSubmitted) await settleNativeSubmission?.(false);
    if (reservation.pending) reservation.release();
    setSendInFlight(false);
    if (!turnStartSucceeded) {
      resetLocalDispatch();
    }
  };

  const onResendUserMessage = async (messageId: MessageId) => {
    const prior = resendInFlightRef.current;
    if (
      prior?.threadKey === routeThreadKey ||
      resentMessageIdsRef.current.has(messageId) ||
      !activeThread ||
      isWorking ||
      isSendBusy ||
      isComposerConnecting ||
      activeEnvironmentUnavailable ||
      activePendingApproval ||
      activePendingUserInput ||
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current
    )
      return;
    const attempt = { threadKey: routeThreadKey, messageId };
    const readThread = () => {
      if (!chatViewMountedRef.current || currentRouteThreadKeyRef.current !== attempt.threadKey)
        return null;
      const thread =
        selectThreadByRef(useStore.getState(), routeThreadRef) ??
        (!isServerThread ? activeThread : undefined);
      if (
        !thread ||
        isThreadEnvironmentUnavailable(thread) ||
        thread.latestTurn?.state === "running" ||
        thread.session?.status === "connecting" ||
        thread.session?.status === "running"
      )
        return null;
      return thread;
    };
    const readSource = () => {
      const thread = readThread();
      if (!thread) return null;
      const saved = thread.messages.find((candidate) => candidate.id === messageId);
      const local = saved
        ? undefined
        : outboxRef.current.rows.find((row) => row.message.id === messageId);
      const message = saved ?? local?.message;
      if (
        !message ||
        (message.originatingTurn?.state !== "error" &&
          !deriveFailedUserMessageIds({ messages: [message], activities: thread.activities }).has(
            messageId,
          ))
      )
        return null;
      return { thread, message, local };
    };
    const source = readSource();
    const controls = readComposerSnapshotForDispatch();
    if (
      !source ||
      !controls ||
      (source.local?.snapshot.astreaContentScope &&
        source.local.snapshot.astreaContentScope !== controls.astreaContentScope)
    )
      return;
    // Local unsent rows are replaced in place; saved rows remain in history.
    const sourceIsLocalRow = source.local !== undefined;
    let transferred = false;
    const stopGeneration = manualStopGenerationByThreadIdRef.current[source.thread.id] ?? 0;
    const isCurrent = () => {
      const thread = readThread();
      if (
        resendInFlightRef.current !== attempt ||
        thread === null ||
        (manualStopGenerationByThreadIdRef.current[source.thread.id] ?? 0) !== stopGeneration ||
        thread.latestTurn?.turnId !== source.thread.latestTurn?.turnId ||
        thread.session?.subagentRuntimeId !== source.thread.session?.subagentRuntimeId ||
        thread.session?.providerInstanceId !== source.thread.session?.providerInstanceId
      )
        return false;
      // Require the exact original until this attempt itself claims it. A
      // canonical arrival wins even if it races asynchronous preparation.
      const current = thread.messages.find((candidate) => candidate.id === messageId);
      if (source.local) {
        return !current && (transferred || outboxRef.current.rows.includes(source.local));
      }
      if (!transferred && resentMessageIdsRef.current.has(messageId)) return false;
      return (
        current !== undefined &&
        current.text === source.message.text &&
        current.createdAt === source.message.createdAt &&
        current.completedAt === source.message.completedAt &&
        JSON.stringify(current.attachments ?? []) ===
          JSON.stringify(source.message.attachments ?? [])
      );
    };
    resendInFlightRef.current = attempt;
    setResendingMessageId(messageId);
    let images: ComposerImageAttachment[] = [];
    try {
      // The outbox owns immutable Files. Reuse their bytes directly instead
      // of fetching a preview URL that the originating tab may have revoked.
      const restored = source.local
        ? {
            images: source.local.snapshot.images,
            files: source.local.snapshot.files,
            unavailableCount: 0,
          }
        : await restoreCanonicalRetryImages(source.message.attachments);
      if (!isCurrent() || sendInFlightRef.current || queueDispatchInFlightRef.current) return;
      if (restored.unavailableCount > 0)
        throw new LocalChatActionError(
          uiText(
            "Attachments could not be restored. Try again when they are available.",
            undefined,
            undefined,
            uiLocale,
          ),
        );
      images = restored.images.map(cloneComposerImageForRetry);
      await onSend(undefined, {
        snapshot: {
          ...controls,
          promptText: source.message.text,
          images,
          files: restored.files,
          // Stored messages already contain any provider prompt formatting.
          providerModels: [],
          promptEffort: null,
        },
        isCurrent,
        onAdmitted: () => {
          transferred = true;
          // A saved row stays in history; mark it so it offers no second retry.
          if (!sourceIsLocalRow) {
            setResentMessageIds((current) => new Set(current).add(messageId));
          }
        },
        previousAttempts: source.message.sendAttempts ?? 1,
        ...(sourceIsLocalRow ? { replacesMessageId: messageId } : {}),
      });
    } catch (error) {
      if (!isCurrent()) return;
      const failure = uiPresentation.describeSendFailureMessage(
        error,
        uiText("Failed to resend message.", undefined, undefined, uiLocale),
      );
      if (sourceIsLocalRow && !sendFailureHasDedicatedControl(failure)) {
        // Keep the explanation on the row that is still unsent.
        setOutbox((existing) => ({
          rows: existing.rows.map((row) =>
            row === source.local
              ? { ...row, message: { ...row.message, sendFailureReason: failure } }
              : row,
          ),
        }));
      } else {
        setThreadError(source.thread.id, failure, routeThreadRef);
      }
    } finally {
      if (!transferred) for (const image of images) revokeBlobPreviewUrl(image.previewUrl);
      if (resendInFlightRef.current === attempt) {
        resendInFlightRef.current = null;
        if (chatViewMountedRef.current) setResendingMessageId(null);
      }
    }
  };

  // One changed callback re-renders every timeline row, and the functions above
  // are new on each render, so the timeline gets fixed ones that call the latest.
  const failedMessageActionsRef = useRef({
    onResendUserMessage,
    onEditFailedMessage,
    onDeleteFailedMessage,
  });
  failedMessageActionsRef.current = {
    onResendUserMessage,
    onEditFailedMessage,
    onDeleteFailedMessage,
  };
  const failedMessageActions = useMemo(
    () => ({
      onResendUserMessage: (messageId: MessageId) =>
        void failedMessageActionsRef.current.onResendUserMessage(messageId),
      onEditFailedMessage: (messageId: MessageId) =>
        failedMessageActionsRef.current.onEditFailedMessage(messageId),
      onDeleteFailedMessage: (messageId: MessageId) =>
        failedMessageActionsRef.current.onDeleteFailedMessage(messageId),
    }),
    [],
  );

  const onSteer = async (e?: { preventDefault: () => void }) => {
    e?.preventDefault();
    if (
      !activeThread ||
      isSendBusy ||
      isComposerConnecting ||
      activeEnvironmentUnavailable ||
      sendInFlightRef.current
    ) {
      return;
    }
    if (activePendingUserInput?.interaction) return;
    if (activePendingProgress) {
      onAdvanceActivePendingUserInput();
      return;
    }
    const composerSnapshot = readComposerSnapshotForDispatch();
    if (!composerSnapshot) return;
    if (
      parseComposerCompactionCommand(composerSnapshot.provider, composerSnapshot.promptText) !==
      null
    ) {
      await onSend(e);
      return;
    }
    const unconfirmedAtSubmit = unconfirmedEnqueueRef.current;
    const snapshot = await prepareSnapshotCafeSecrets(composerSnapshot);
    if (!snapshot || unconfirmedEnqueueRef.current !== unconfirmedAtSubmit) return;
    const { hasSendableContent } = deriveComposerSendState({
      prompt: snapshot.promptText,
      imageCount: snapshot.images.length,
      fileCount: snapshot.files.length,
    });
    if (!hasSendableContent) return;
    updateManualStopBarrier(activeThread.id, null);
    const delivery = decideFollowUpDelivery({
      phase: followUpQueuePhase,
      requestedSteer: true,
      liveSteerSupported: snapshot.axiomCommand === undefined && activeProviderLiveSteerAvailable,
    });
    if (unconfirmedEnqueueRef.current?.command.promptText === snapshot.promptText) {
      await enqueueFollowUpSnapshot(snapshot);
      return;
    }
    if (delivery === "send") {
      await onSend(e);
      return;
    }
    keepSendingTabOpen();
    if (delivery === "queue") {
      pinTimelineToEndForLocalMessage();
      await enqueueFollowUpSnapshot(snapshot);
      return;
    }
    await dispatchSteerSnapshot(snapshot);
  };

  const onToggleFollowUpQueueItem = (itemId: string) => {
    if (!activeThreadId) return;
    if (isServerFollowUpQueue && serverFollowUpItemById.has(itemId)) {
      const serverItem = serverFollowUpItemById.get(itemId)!;
      const canExpand =
        uiPresentation.canExpandQueuedFollowUpText(serverItem.promptText) ||
        serverItem.attachments.length > 0;
      setExpandedServerFollowUpIds((existing) => ({
        ...existing,
        [itemId]: canExpand ? !existing[itemId] : false,
      }));
      return;
    }
    setFollowUpQueueByThreadId((existing) => {
      const current = existing[activeThreadId] ?? EMPTY_FOLLOW_UP_QUEUE;
      if (current.length === 0) return existing;
      let changed = false;
      const nextItems: FollowUpQueueItem[] = [];
      for (const item of current) {
        if (item.id !== itemId) {
          nextItems.push(item);
          continue;
        }
        if (
          !uiPresentation.canExpandQueuedFollowUpText(item.promptText) &&
          item.images.length === 0 &&
          item.files.length === 0
        ) {
          changed = changed || item.expanded;
          nextItems.push({ ...item, expanded: false });
          continue;
        }
        changed = true;
        nextItems.push({
          ...item,
          expanded: !item.expanded,
        });
      }
      if (!changed) return existing;
      return {
        ...existing,
        [activeThreadId]: nextItems,
      };
    });
  };

  const armPendingSteerInterruptRecovery = (thread: Thread): void => {
    if (thread.session?.provider !== "codex") {
      return;
    }
    const pendingSteers = pendingSteerDispatchesForThread(
      pendingSteerDispatchByMessageIdRef.current,
      thread.id,
    ).filter((pending) => pending.snapshot.provider === "codex");
    if (pendingSteers.length === 0) {
      return;
    }

    const requestedAt = new Date().toISOString();
    const recovery: PendingSteerInterruptRecovery = {
      environmentId: thread.environmentId,
      threadId: thread.id,
      interruptedTurnId: thread.session?.activeTurnId ?? thread.latestTurn?.turnId ?? null,
      pendingMessageIds: pendingSteers.map((pending) => pending.messageId),
      requestedAt,
    };
    updatePendingSteerInterruptRecoveries((current) => ({
      ...current,
      [thread.id]: recovery,
    }));
    recordFollowUpQueueDebugAttempt("pending-steer-interrupt", "armed", {
      threadId: thread.id,
    });
  };

  const dispatchFollowUpQueueInterrupt = async (item: FollowUpQueueItem) => {
    const api = readEnvironmentApi(environmentId);
    if (!api) {
      recordFollowUpQueueDebugAttempt("manual-interrupt", "environment-api-missing", {
        threadId: item.threadId,
        itemId: item.id,
      });
      toastManager.add({
        type: "error",
        title: uiText("Could not interrupt turn", undefined, undefined, uiLocale),
        description: uiText("Cafe Code is not connected.", undefined, undefined, uiLocale),
      });
      return;
    }
    if (!activeThread || activeThread.id !== item.threadId) {
      recordFollowUpQueueDebugAttempt("manual-interrupt", "thread-not-active", {
        threadId: item.threadId,
        itemId: item.id,
      });
      return;
    }

    const turnId = activeThread.session?.activeTurnId ?? undefined;
    updateManualStopBarrier(item.threadId, null);
    armPendingSteerInterruptRecovery(activeThread);
    recordFollowUpQueueDebugAttempt("manual-interrupt", "interrupt-requested", {
      threadId: item.threadId,
      itemId: item.id,
    });

    try {
      await api.orchestration.dispatchCommand({
        type: "thread.turn.interrupt",
        commandId: newCommandId(),
        threadId: item.threadId,
        ...(turnId !== undefined ? { turnId } : {}),
        createdAt: new Date().toISOString(),
      });
      setThreadError(item.threadId, null);
    } catch (error) {
      updatePendingSteerInterruptRecoveries((current) => {
        if (!(item.threadId in current)) {
          return current;
        }
        const next = { ...current };
        delete next[item.threadId];
        return next;
      });
      const message = describeSendFailureMessage(
        error,
        uiText("Failed to interrupt active turn.", undefined, undefined, uiLocale),
      );
      recordFollowUpQueueDebugAttempt("manual-interrupt", "interrupt-failed", {
        threadId: item.threadId,
        itemId: item.id,
      });
      setThreadError(item.threadId, message);
      toastManager.add({
        type: "error",
        title: uiText("Could not interrupt turn", undefined, undefined, uiLocale),
        description: message,
      });
    }
  };

  const onActivateFollowUpQueueItem = (itemId: string) => {
    if (!activeThreadId) return;
    if (isServerFollowUpQueue && activeThread) {
      const serverItem = serverFollowUpItemById.get(itemId);
      if (serverItem) {
        if (queueEditingItemId || sendInFlightRef.current || queueDispatchInFlightRef.current) {
          return;
        }
        const api = readEnvironmentApi(activeThread.environmentId);
        if (!api) return;
        const action = decideQueuedFollowUpAction({
          phase: followUpQueuePhase,
          liveSteerSupported:
            serverItem.axiomCommand === undefined && activeProviderLiveSteerAvailable,
          canDispatchNow: true,
        });
        if (action === "steer") {
          const queued = mappedServerFollowUpItems.find((item) => item.id === itemId);
          if (!queued || !canActivateServerSteer(activeThread, queued)) return;
        }
        updateManualStopBarrier(activeThread.id, null);
        const mode =
          action === "steer"
            ? ("steer" as const)
            : action === "interrupt"
              ? ("interrupt-and-send" as const)
              : ("auto" as const);
        if (mode === "interrupt-and-send") {
          armPendingSteerInterruptRecovery(activeThread);
        }
        setQueueDispatchInFlight(true);
        void api.orchestration
          .dispatchCommand({
            type: "thread.follow-up.send-now",
            commandId: newCommandId(),
            threadId: activeThread.id,
            itemId: serverItem.id,
            expectedRevision: serverItem.revision,
            mode,
            createdAt: new Date().toISOString(),
          })
          .then(
            () => {
              setThreadError(activeThread.id, null);
            },
            (error) => {
              setThreadError(
                activeThread.id,
                describeSendFailureMessage(
                  error,
                  uiText("Failed to send queued follow-up.", undefined, undefined, uiLocale),
                ),
              );
            },
          )
          .finally(() => {
            setQueueDispatchInFlight(false);
          });
        return;
      }
    }
    const item = followUpQueueByThreadIdRef.current[activeThreadId]?.find(
      (entry) => entry.id === itemId,
    );
    if (
      !item ||
      item.environmentId !== environmentId ||
      queueEditingItemId ||
      item.dispatchState === "claimed"
    )
      return;

    if (item.automaticSteerRetry?.dispatchFailed) {
      if (!canRetryAutomaticSteerItem(item)) return;
      // Retrying is a new delivery attempt for the exact durable input, never
      // an edited/new message. The server remains the final content-identity
      // and retry-authority guard, including races with another renderer.
      const retryItem: FollowUpQueueItem = {
        ...item,
        blockedReason: null,
        automaticSteerRetry: {
          sourceMessageId: item.automaticSteerRetry.sourceMessageId,
          nonSteerableTurnKind: item.automaticSteerRetry.nonSteerableTurnKind,
          ...(item.automaticSteerRetry.legacyRootCompletionRetry
            ? { legacyRootCompletionRetry: item.automaticSteerRetry.legacyRootCompletionRetry }
            : {}),
        },
      };
      recordFollowUpQueueDebugAttempt("manual-steer-retry", "dispatch-requested", {
        threadId: item.threadId,
        itemId: item.id,
      });
      updateManualStopBarrier(item.threadId, null);
      if (followUpQueuePhase === "running") {
        void dispatchSteerSnapshot(retryItem, { queuedItem: retryItem });
      } else {
        void dispatchFollowUpTurnStartRef.current?.(retryItem);
      }
      return;
    }

    // Clicking a specific queued row selects that input, not the queue head.
    // A rejected earlier follow-up still waits for its own safe retry boundary;
    // it must not suppress an unrelated manual steer. Automatic dispatch above
    // continues to use the head's FIFO/retry barriers unchanged.
    updateManualStopBarrier(item.threadId, null);
    const action = decideQueuedFollowUpAction({
      phase: followUpQueuePhase,
      liveSteerSupported: item.axiomCommand === undefined && activeProviderLiveSteerAvailable,
      canDispatchNow:
        followUpQueuePhase === "running"
          ? canDispatchRunningQueuedFollowUp({
              phase: followUpQueuePhase,
              sessionRunning: activeThread?.session?.status === "running",
              firstItemBlocked: Boolean(item.automaticSteerRetry && item.blockedReason !== null),
              automaticSteerRetryBlocked:
                activeThread === undefined ||
                resolveAutomaticSteerRetryBlocker({
                  item,
                  thread: activeThread,
                  phase: followUpQueuePhase,
                }) !== null,
              isConnecting: isComposerConnecting,
              isEnvironmentUnavailable: activeEnvironmentUnavailable,
              isDispatchInFlight:
                sendInFlightRef.current ||
                queueDispatchInFlightRef.current ||
                Boolean(activeQueuedFollowUpPendingDispatch),
            })
          : followUpQueueCanStartTurn,
    });

    if (action === "send") {
      void dispatchFollowUpTurnStartRef.current?.(item);
      return;
    }

    if (action === "steer") {
      const retryBlocker =
        activeThread !== undefined
          ? resolveAutomaticSteerRetryBlocker({
              item,
              thread: activeThread,
              phase: followUpQueuePhase,
            })
          : "review-active-turn";
      if (retryBlocker !== null) {
        recordFollowUpQueueDebugAttempt("manual-activate", retryBlocker, {
          threadId: item.threadId,
          itemId: item.id,
        });
        return;
      }
      void dispatchSteerSnapshot(item, { queuedItem: item });
      return;
    }

    if (action === "interrupt") {
      void dispatchFollowUpQueueInterrupt(item);
      return;
    }

    recordFollowUpQueueDebugAttempt("manual-activate", "queued-follow-up-not-ready", {
      threadId: item.threadId,
      itemId: item.id,
    });
  };

  const onRemoveFollowUpQueueItem = (itemId: string) => {
    if (!activeThreadId) return;
    if (queueEditingItemId || sendInFlightRef.current || queueDispatchInFlightRef.current) return;
    if (isServerFollowUpQueue && activeThread) {
      const serverItem = serverFollowUpItemById.get(itemId);
      if (serverItem) {
        const api = readEnvironmentApi(activeThread.environmentId);
        if (!api) return;
        setQueueDispatchInFlight(true);
        void api.orchestration
          .dispatchCommand({
            type: "thread.follow-up.remove",
            commandId: newCommandId(),
            threadId: activeThread.id,
            itemId: serverItem.id,
            removedAt: new Date().toISOString(),
          })
          .then(
            () => {
              setThreadError(activeThread.id, null);
            },
            (error) => {
              setThreadError(
                activeThread.id,
                describeSendFailureMessage(
                  error,
                  uiText("Failed to remove queued follow-up.", undefined, undefined, uiLocale),
                ),
              );
            },
          )
          .finally(() => {
            setQueueDispatchInFlight(false);
          });
        return;
      }
    }
    const item = followUpQueueByThreadIdRef.current[activeThreadId]?.find(
      (entry) => entry.id === itemId,
    );
    if (!item) return;
    if (!item.automaticSteerRetry) {
      const scope = { environmentId: item.environmentId, threadId: item.threadId, itemId: item.id };
      const removed = item.claimedDispatch
        ? queuePersistence.settleClaim({ ...scope, ...item.claimedDispatch })
        : queuePersistence.removePending(scope);
      if (!removed.ok) {
        setThreadError(activeThreadId, removed.error);
        return;
      }
    }
    removeFollowUpQueueItem(activeThreadId, itemId, true);
  };

  const onEditFollowUpQueueItem = async (itemId: string) => {
    if (
      !activeThread ||
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current ||
      queueEditingItemId
    )
      return;
    const serverItem = isServerFollowUpQueue ? serverFollowUpItemById.get(itemId) : undefined;
    if (serverItem) {
      if (activeThread.messages.some((message) => message.id === MessageId.make(serverItem.id))) {
        setThreadError(
          activeThread.id,
          uiText(
            "This queued message is no longer safely editable. Reload to check its delivery status.",
            undefined,
            undefined,
            uiLocale,
          ),
        );
        return;
      }
      const api = readEnvironmentApi(activeThread.environmentId);
      if (!api) return;
      const store = useComposerDraftStore.getState();
      const draft = store.getComposerDraft(composerDraftTarget);
      const heldTarget = {
        environmentId: activeThread.environmentId,
        threadId: activeThread.id,
        itemId: serverItem.id,
      };
      setSendInFlight(true);
      setQueueDispatchInFlight(true);
      let holdAcquired = false;
      let stage: "hold" | "verify" | "draft" = "hold";
      try {
        if (api.orchestration.setFollowUpEditHold) {
          await api.orchestration.setFollowUpEditHold({
            threadId: activeThread.id,
            itemId: serverItem.id,
          });
          holdAcquired = true;
        }
        stage = "verify";
        const latestThread = selectThreadByRef(
          useStore.getState(),
          scopeThreadRef(activeThread.environmentId, activeThread.id),
        );
        const stillPending = latestThread?.queuedFollowUps?.find(
          (entry) => entry.id === serverItem.id && entry.revision === serverItem.revision,
        );
        if (!stillPending) {
          throw new Error("queued item changed");
        }
        stage = "draft";
        if (draft && !draft.nativeInstanceId && draft.images.length > 0) {
          const persistableImages = draft.images.filter((image) => !image.persistedAttachmentId);
          if (needsImageStreaming(persistableImages)) throw new Error("draft persistence failed");
          const persisted = await Promise.all(
            persistableImages.map(async (image) => ({
              id: image.id,
              name: image.name,
              mimeType: image.mimeType,
              sizeBytes: image.sizeBytes,
              dataUrl: await readFileAsDataUrl(image.file),
            })),
          );
          store.syncPersistedAttachments(composerDraftTarget, persisted);
        }
        if (
          draft?.nativeInstanceId
            ? !(await flushAstreaDraft(composerDraftTarget))
            : !flushComposerDraftPersistence()
        ) {
          throw new Error("draft persistence failed");
        }
        if (
          !store.beginQueueEdit(composerDraftTarget, serverItem.id, {
            queueEditingRevision: serverItem.revision,
            prompt: serverItem.promptText,
            ...(serverItem.axiomCommand !== undefined
              ? { axiomCommand: serverItem.axiomCommand }
              : {}),
            ...(serverItem.axiomWebEnabled !== undefined
              ? { axiomWebEnabled: serverItem.axiomWebEnabled }
              : {}),
            ...(serverItem.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: serverItem.axiomMcpRevision }
              : {}),
            images: composerImagesFromQueuedFollowUp(
              activeThread.environmentId,
              serverItem.attachments,
            ),
            files: filesFromQueuedFollowUp(serverItem.attachments).map((attachment) =>
              composerFileFromAttachment(activeThread.environmentId, activeThread.id, attachment),
            ),
            modelSelection: serverItem.modelSelection,
          })
        ) {
          throw new Error("beginQueueEdit failed");
        }
        if (
          draft?.nativeInstanceId
            ? !(await flushAstreaDraft(composerDraftTarget))
            : !flushComposerDraftPersistence()
        ) {
          store.finishQueueEdit(composerDraftTarget);
          throw new Error("edit persistence failed");
        }
        editingServerFollowUpRef.current = heldTarget;
        if (currentRouteThreadKeyRef.current !== routeThreadKey) {
          editingServerFollowUpRef.current = null;
          if (holdAcquired && api.orchestration.setFollowUpEditHold) {
            void api.orchestration
              .setFollowUpEditHold({ threadId: activeThread.id, itemId: null })
              .catch(() => undefined);
          }
          return;
        }
        promptRef.current = serverItem.promptText;
        composerImagesRef.current = store.getComposerDraft(composerDraftTarget)?.images ?? [];
        composerRef.current?.resetCursorState({ prompt: serverItem.promptText });
        scheduleComposerFocus();
      } catch (error) {
        if (holdAcquired && api.orchestration.setFollowUpEditHold) {
          void api.orchestration
            .setFollowUpEditHold({ threadId: activeThread.id, itemId: null })
            .catch(() => undefined);
        }
        const message =
          stage === "hold"
            ? describeSendFailureMessage(
                error,
                uiText(
                  "Failed to lock queued message for editing.",
                  undefined,
                  undefined,
                  uiLocale,
                ),
              )
            : stage === "verify"
              ? uiText(
                  "This queued message is no longer safely editable. Reload to check its delivery status.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : draft?.nativeInstanceId
                ? uiText(
                    "AstreaAI could not sync this draft. Keep this page open and retry.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "The current draft could not be saved. Keep it open and retry editing the queue after freeing browser storage.",
                    undefined,
                    undefined,
                    uiLocale,
                  );
        setThreadError(activeThread.id, message);
      } finally {
        setSendInFlight(false);
        setQueueDispatchInFlight(false);
      }
      return;
    }
    const item = followUpQueueByThreadIdRef.current[activeThread.id]?.find(
      (entry) => entry.id === itemId,
    );
    if (
      !item ||
      item.automaticSteerRetry ||
      item.dispatchState === "claimed" ||
      item.environmentId !== activeThread.environmentId ||
      activeThread.messages.some((message) => message.id === item.id)
    )
      return;
    const persisted = queuePersistence.load(item.environmentId);
    if (
      !persisted.ok ||
      !persisted.value.pending.some(
        (entry) => entry.id === item.id && entry.threadId === item.threadId,
      )
    ) {
      setThreadError(
        activeThread.id,
        uiText(
          "This queued message is no longer safely editable. Reload to check its delivery status.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(composerDraftTarget);
    setSendInFlight(true);
    setQueueDispatchInFlight(true);
    try {
      if (draft && draft.images.length > 0) {
        // Finish encoding the parked draft before switching the composer: its
        // old persistence effect is cancelled when the editable images change.
        if (needsImageStreaming(draft.images)) throw new Error("draft persistence failed");
        const persisted = await Promise.all(
          draft.images.map(async (image) => ({
            id: image.id,
            name: image.name,
            mimeType: image.mimeType,
            sizeBytes: image.sizeBytes,
            dataUrl: await readFileAsDataUrl(image.file),
          })),
        );
        store.syncPersistedAttachments(composerDraftTarget, persisted);
      }
      if (!flushComposerDraftPersistence()) throw new Error("draft persistence failed");
    } catch {
      setThreadError(
        activeThread.id,
        uiText(
          "The current draft could not be saved. Keep it open and retry editing the queue after freeing browser storage.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    } finally {
      setSendInFlight(false);
      setQueueDispatchInFlight(false);
    }
    if (
      !store.beginQueueEdit(composerDraftTarget, item.id, {
        prompt: item.promptText,
        ...(item.axiomCommand !== undefined ? { axiomCommand: item.axiomCommand } : {}),
        ...(item.axiomWebEnabled !== undefined ? { axiomWebEnabled: item.axiomWebEnabled } : {}),
        ...(item.axiomMcpRevision !== undefined ? { axiomMcpRevision: item.axiomMcpRevision } : {}),
        images: item.images.map(cloneComposerImageForRetry),
        files: item.files.map((attachment) =>
          composerFileFromAttachment(item.environmentId, item.threadId, attachment),
        ),
        modelSelection: item.modelSelection,
      })
    )
      return;
    if (!flushComposerDraftPersistence()) {
      store.finishQueueEdit(composerDraftTarget);
      setThreadError(
        activeThread.id,
        uiText(
          "The current draft could not be saved. Queue editing was cancelled; your draft is still here.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
    promptRef.current = item.promptText;
    composerImagesRef.current = store.getComposerDraft(composerDraftTarget)?.images ?? [];
    composerRef.current?.resetCursorState({ prompt: item.promptText });
    scheduleComposerFocus();
  };

  const releaseServerEditHold = useCallback(
    (target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null) => {
      if (!target) return;
      const api = readEnvironmentApi(target.environmentId);
      if (!api?.orchestration.setFollowUpEditHold) return;
      void api.orchestration
        .setFollowUpEditHold({ threadId: target.threadId, itemId: null })
        .catch(() => undefined);
    },
    [],
  );

  const onRevertToTurnCount = async (target: {
    readonly messageId: MessageId;
    readonly turnCount: number;
  }) => {
    const capturedEnvironmentId = environmentId;
    const api = readEnvironmentApi(capturedEnvironmentId);
    const localApi = readLocalApi();
    if (
      !api ||
      !localApi ||
      !activeThread ||
      !canRevertThreadProvider ||
      isRevertingCheckpoint ||
      pendingRevertRef.current !== null ||
      revertConfirmationInFlightRef.current
    ) {
      return;
    }

    const capturedThread = activeThread;
    const capturedThreadRef = scopeThreadRef(capturedThread.environmentId, capturedThread.id);
    const capturedRouteThreadKey = routeThreadKey;
    const capturedDraftTarget = composerDraftTarget;

    if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
      setThreadError(
        capturedThread.id,
        uiText(
          "Reconnect {environment} before reverting messages.",
          {
            environment: activeEnvironmentUnavailableLabel,
          },
          undefined,
          uiLocale,
        ),
        capturedThreadRef,
      );
      return;
    }
    if (phase === "running" || isSendBusy || isComposerConnecting) {
      setThreadError(
        capturedThread.id,
        uiText(
          "Interrupt the current turn before reverting messages.",
          undefined,
          undefined,
          uiLocale,
        ),
        capturedThreadRef,
      );
      return;
    }

    const currentDraft = useComposerDraftStore.getState().getComposerDraft(capturedDraftTarget);
    if (!currentDraft?.queueEditingItemId) {
      if ((currentDraft?.files ?? []).some((file) => file.status !== "ready")) {
        setThreadError(
          capturedThread.id,
          uiText(
            "Finish or remove every file upload before reverting.",
            undefined,
            undefined,
            uiLocale,
          ),
          capturedThreadRef,
        );
        return;
      }
      if (needsCafeSecretAdmission(currentDraft?.prompt ?? "")) {
        const composerSnapshot = readComposerSnapshotForDispatch();
        const prepared = composerSnapshot
          ? await prepareSnapshotCafeSecrets(composerSnapshot)
          : null;
        if (!prepared) {
          return;
        }
      }
    }

    const targetMessage = capturedThread.messages.find(
      (message) => message.id === target.messageId && message.role === "user",
    );
    if (!targetMessage) {
      return;
    }

    revertConfirmationInFlightRef.current = true;
    let confirmed = false;
    try {
      confirmed = await localApi.dialogs.confirm(
        uiText(
          "Revert conversation to this message?\nThis message will be moved back into your composer box, and newer messages will be discarded.\nThis action cannot be undone.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
    } finally {
      revertConfirmationInFlightRef.current = false;
    }
    if (!confirmed || !chatViewMountedRef.current) {
      return;
    }

    setIsRevertingCheckpoint(true);
    setThreadError(capturedThread.id, null, capturedThreadRef);
    const { images, files } = await snapshotRevertedMessageAttachments(
      capturedThread.environmentId,
      capturedThread.id,
      targetMessage.attachments,
    );
    if (!chatViewMountedRef.current) {
      for (const image of images) {
        revokeBlobPreviewUrl(image.previewUrl);
      }
      return;
    }

    const latestThread =
      selectThreadByRef(useStore.getState(), capturedThreadRef) ?? capturedThread;
    const nextPending: PendingMessageRevert = {
      id: newCommandId(),
      environmentId: capturedThread.environmentId,
      threadId: capturedThread.id,
      routeThreadKey: capturedRouteThreadKey,
      draftTarget: capturedDraftTarget,
      messageId: target.messageId,
      turnCount: target.turnCount,
      promptText: normalizeRevertedMessagePromptText(targetMessage),
      images,
      files,
      baselineActivityIds: new Set(latestThread.activities.map((activity) => activity.id)),
    };
    pendingRevertRef.current = nextPending;
    setPendingRevert(nextPending);

    try {
      await api.orchestration.dispatchCommand({
        type: "thread.checkpoint.revert",
        commandId: newCommandId(),
        threadId: capturedThread.id,
        turnCount: target.turnCount,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      for (const image of nextPending.images) {
        revokeBlobPreviewUrl(image.previewUrl);
      }
      pendingRevertRef.current = null;
      setPendingRevert(null);
      setIsRevertingCheckpoint(false);
      setThreadError(
        capturedThread.id,
        describeSendFailureMessage(
          err,
          uiText("Failed to revert messages.", undefined, undefined, uiLocale),
        ),
        capturedThreadRef,
      );
    }
  };

  useEffect(() => {
    if (!pendingRevert || pendingRevertRef.current?.id !== pendingRevert.id) {
      return;
    }
    const targetRef = scopeThreadRef(pendingRevert.environmentId, pendingRevert.threadId);
    if (!pendingRevertThread) {
      for (const image of pendingRevert.images) {
        revokeBlobPreviewUrl(image.previewUrl);
      }
      pendingRevertRef.current = null;
      setPendingRevert(null);
      setIsRevertingCheckpoint(false);
      return;
    }

    const failureActivity = pendingRevertThread.activities.find(
      (activity) =>
        !pendingRevert.baselineActivityIds.has(activity.id) &&
        activity.kind === "checkpoint.revert.failed",
    );
    if (failureActivity) {
      const detail =
        typeof failureActivity.payload === "object" &&
        failureActivity.payload !== null &&
        "detail" in failureActivity.payload &&
        typeof failureActivity.payload.detail === "string"
          ? failureActivity.payload.detail
          : uiText("Failed to revert messages.", undefined, undefined, uiLocale);
      for (const image of pendingRevert.images) {
        revokeBlobPreviewUrl(image.previewUrl);
      }
      pendingRevertRef.current = null;
      setPendingRevert(null);
      setIsRevertingCheckpoint(false);
      setThreadError(pendingRevert.threadId, detail, targetRef);
      return;
    }

    const maxCheckpointTurnCount = pendingRevertThread.turnDiffSummaries.reduce(
      (max, summary) => Math.max(max, summary.checkpointTurnCount ?? 0),
      0,
    );
    const reverted =
      !pendingRevertThread.messages.some((message) => message.id === pendingRevert.messageId) &&
      maxCheckpointTurnCount <= pendingRevert.turnCount;
    if (!reverted) {
      return;
    }

    const settled = pendingRevert;
    pendingRevertRef.current = null;
    setPendingRevert(null);

    void (async () => {
      let transferredRevertedImages = false;
      try {
        if (optimisticOwnerRef.current === settled.routeThreadKey) {
          setOptimisticUserMessages((existing) => {
            for (const message of existing) {
              revokeUserMessagePreviewUrls(message);
            }
            return [];
          });
        }

        const draftStore = useComposerDraftStore.getState();
        const currentDraftBeforeCancel = draftStore.getComposerDraft(settled.draftTarget);
        const didCancelQueueEdit = Boolean(currentDraftBeforeCancel?.queueEditingItemId);
        if (didCancelQueueEdit) {
          const held = editingServerFollowUpRef.current;
          if (
            held &&
            held.environmentId === settled.environmentId &&
            held.threadId === settled.threadId
          ) {
            editingServerFollowUpRef.current = null;
            releaseServerEditHold(held);
          }
          draftStore.finishQueueEdit(settled.draftTarget, false);
        }

        const retainedMessageIds = new Set(
          pendingRevertThread.messages.map((message) => message.id),
        );
        const currentLocalItems = followUpQueueByThreadIdRef.current[settled.threadId] ?? [];
        let remainingLocalItems = currentLocalItems.filter(
          (item) =>
            item.environmentId !== settled.environmentId ||
            !item.automaticSteerRetry ||
            retainedMessageIds.has(item.automaticSteerRetry.sourceMessageId),
        );
        if (remainingLocalItems.length !== currentLocalItems.length) {
          const remainingSet = new Set(remainingLocalItems);
          for (const item of currentLocalItems) {
            if (!remainingSet.has(item)) {
              revokeQueuedFollowUpPreviewUrls(item);
            }
          }
          setFollowUpQueueByThreadId((current) => {
            const next = { ...current };
            if (remainingLocalItems.length === 0) {
              delete next[settled.threadId];
            } else {
              next[settled.threadId] = remainingLocalItems;
            }
            return next;
          });
        }

        const existingDraft = draftStore.getComposerDraft(settled.draftTarget);
        const existingPrompt = existingDraft?.prompt ?? "";
        const existingImages = existingDraft?.images ?? [];
        const existingFiles = existingDraft?.files ?? [];
        const hasExistingDraft =
          existingPrompt.trim().length > 0 || existingImages.length > 0 || existingFiles.length > 0;

        if (hasExistingDraft) {
          let readyFiles: import("@cafecode/contracts").ChatFileAttachment[];
          try {
            readyFiles = readyComposerFiles(existingFiles, settled.environmentId, settled.threadId);
          } catch (error) {
            setThreadError(
              settled.threadId,
              error instanceof Error
                ? error.message
                : uiText(
                    "Finish or remove every file upload before reverting.",
                    undefined,
                    undefined,
                    uiLocale,
                  ),
              targetRef,
            );
            return;
          }

          const serverConfigForTarget = getWorkspaceServerConfig(settled.environmentId);
          const serverProviders = serverConfigForTarget?.providers ?? EMPTY_PROVIDERS;
          const targetInstanceId =
            existingDraft?.activeProvider ?? pendingRevertThread.modelSelection.instanceId;
          const matchedProvider = serverProviders.find(
            (provider) => provider.instanceId === targetInstanceId,
          );
          const stashDriver =
            matchedProvider?.driver ??
            (isProviderDriverKind(targetInstanceId)
              ? targetInstanceId
              : (pendingRevertThread.session?.provider ?? ProviderDriverKind.make("codex")));
          const stashModelSelection =
            existingDraft?.modelSelectionByProvider[targetInstanceId] ??
            (targetInstanceId === pendingRevertThread.modelSelection.instanceId
              ? pendingRevertThread.modelSelection
              : createModelSelection(
                  targetInstanceId,
                  matchedProvider?.models.find((model) => !model.isCustom)?.slug ??
                    pendingRevertThread.modelSelection.model,
                ));
          const stashProviderModels = matchedProvider?.models ?? [];
          const stashInteractionMode = chatInteractionModeForServer(
            settled.environmentId,
            stashDriver,
          );
          const activeSendCtx =
            !didCancelQueueEdit && currentRouteThreadKeyRef.current === settled.routeThreadKey
              ? composerRef.current?.getSendContext()
              : undefined;

          let stashedPrompt = existingPrompt;
          if (needsCafeSecretAdmission(existingPrompt)) {
            const prepared = await prepareCafeSecretsForSend({
              environmentId: settled.environmentId,
              threadId: settled.threadId,
              instanceId: stashModelSelection.instanceId,
              driver: stashDriver,
              text: existingPrompt,
            });
            if (!prepared.ok) {
              if (currentRouteThreadKeyRef.current === settled.routeThreadKey) {
                composerRef.current?.reportCafeSecretIssue(prepared.issue, existingPrompt);
              } else {
                setThreadError(
                  settled.threadId,
                  cafeSecretIssueMessage(prepared.issue, uiLocale),
                  targetRef,
                );
              }
              return;
            }
            stashedPrompt = prepared.text;
          }

          const targetCapabilities =
            serverConfigForTarget?.environment.capabilities ??
            readWorkspaceEnvironmentDescriptor(settled.environmentId)?.capabilities;
          const useServerQueue = supportsServerFollowUpQueue(targetCapabilities);

          const contentScope = astreaContentScope(matchedProvider);
          if (
            (stashDriver === "axiom" || existingDraft?.nativeInstanceId) &&
            (!useServerQueue || !contentScope || contentScope !== existingDraft?.nativeContentScope)
          ) {
            setThreadError(
              settled.threadId,
              uiText(
                "Update Cafe Code and AstreaAI to queue messages with encrypted storage.",
                undefined,
                undefined,
                uiLocale,
              ),
              targetRef,
            );
            return;
          }
          if (useServerQueue) {
            const api = readEnvironmentApi(settled.environmentId);
            if (!api) {
              setThreadError(
                settled.threadId,
                uiText("Cafe Code is not connected.", undefined, undefined, uiLocale),
                targetRef,
              );
              return;
            }
            try {
              const attachments = await buildServerFollowUpEnqueueAttachments(
                existingImages,
                readyFiles,
                {
                  environmentId: settled.environmentId,
                  streamTarget:
                    stashDriver === "axiom" || contentScope || existingDraft?.nativeInstanceId
                      ? undefined
                      : targetRef,
                },
              );
              await api.orchestration.dispatchCommand({
                type: "thread.follow-up.enqueue",
                ...(contentScope ? { astreaContentScope: contentScope } : {}),
                commandId: newCommandId(),
                threadId: settled.threadId,
                itemId: FollowUpQueueItemId.make(newMessageId()),
                promptText: stashedPrompt,
                attachments,
                modelSelection: stashModelSelection,
                ...(activeSendCtx?.deliveryPriority !== undefined && stashDriver === "claudeAgent"
                  ? { deliveryPriority: activeSendCtx.deliveryPriority }
                  : {}),
                ...(existingDraft?.axiomWebEnabled !== undefined && stashDriver === "axiom"
                  ? { axiomWebEnabled: existingDraft.axiomWebEnabled }
                  : {}),
                ...(existingDraft?.axiomCommand !== undefined && stashDriver === "axiom"
                  ? { axiomCommand: existingDraft.axiomCommand }
                  : {}),
                ...(existingDraft?.axiomMcpRevision !== undefined && stashDriver === "axiom"
                  ? { axiomMcpRevision: existingDraft.axiomMcpRevision }
                  : {}),
                runtimeMode: pendingRevertThread.runtimeMode,
                interactionMode: stashInteractionMode,
                pauseQueue: true,
                createdAt: new Date().toISOString(),
              });
            } catch (error) {
              setThreadError(
                settled.threadId,
                describeSendFailureMessage(
                  error,
                  uiText(
                    "Failed to stash composer draft into paused queue.",
                    undefined,
                    undefined,
                    uiLocale,
                  ),
                ),
                targetRef,
              );
              return;
            }
          } else {
            const stashedItem: FollowUpQueueItem = {
              id: newMessageId(),
              environmentId: settled.environmentId,
              threadId: settled.threadId,
              queuedAt: new Date().toISOString(),
              expanded: false,
              blockedReason: null,
              dispatchState: "pending",
              promptText: stashedPrompt,
              images: existingImages.map(cloneComposerImageForRetry),
              files: readyFiles,
              provider: stashDriver,
              model: stashModelSelection.model,
              providerModels: stashProviderModels,
              promptEffort: activeSendCtx?.selectedPromptEffort ?? null,
              modelSelection: stashModelSelection,
              runtimeMode: pendingRevertThread.runtimeMode,
              interactionMode: stashInteractionMode,
              ...(activeSendCtx?.deliveryPriority !== undefined && stashDriver === "claudeAgent"
                ? { deliveryPriority: activeSendCtx.deliveryPriority }
                : {}),
              ...(activeSendCtx?.subagentLimits !== undefined
                ? { subagentLimits: activeSendCtx.subagentLimits }
                : {}),
              ...(activeSendCtx?.codexContextWindowOverride !== undefined
                ? { codexContextWindowOverride: activeSendCtx.codexContextWindowOverride }
                : {}),
              ...(existingDraft?.axiomWebEnabled !== undefined && stashDriver === "axiom"
                ? { axiomWebEnabled: existingDraft.axiomWebEnabled }
                : {}),
              ...(existingDraft?.axiomCommand !== undefined && stashDriver === "axiom"
                ? { axiomCommand: existingDraft.axiomCommand }
                : {}),
              ...(existingDraft?.axiomMcpRevision !== undefined && stashDriver === "axiom"
                ? { axiomMcpRevision: existingDraft.axiomMcpRevision }
                : {}),
            };
            const saved = await persistFollowUpQueues(settled.environmentId, {
              [settled.threadId]: [stashedItem],
            });
            if (!saved.ok) {
              revokeQueuedFollowUpPreviewUrls(stashedItem);
              setThreadError(settled.threadId, saved.error, targetRef);
              return;
            }
            updateManualStopBarrier(settled.threadId, {
              threadId: settled.threadId,
              interruptedTurnId: pendingRevertThread.latestTurn?.turnId ?? null,
              requestedAt: new Date().toISOString(),
            });
            setFollowUpQueueByThreadId((current) => ({
              ...current,
              [settled.threadId]: [...(current[settled.threadId] ?? []), stashedItem],
            }));
            remainingLocalItems = [...remainingLocalItems, stashedItem];
          }
        }
        if (remainingLocalItems.length > 0) {
          updateManualStopBarrier(settled.threadId, {
            threadId: settled.threadId,
            interruptedTurnId: pendingRevertThread.latestTurn?.turnId ?? null,
            requestedAt: new Date().toISOString(),
          });
        }

        draftStore.clearComposerContent(settled.draftTarget);
        for (const image of existingImages) {
          revokeBlobPreviewUrl(image.previewUrl);
        }
        draftStore.setPrompt(settled.draftTarget, settled.promptText);
        if (settled.images.length > 0) {
          draftStore.addImages(settled.draftTarget, settled.images);
        }
        transferredRevertedImages = true;
        if (settled.files.length > 0) {
          draftStore.setFiles(settled.draftTarget, settled.files);
        }
        if (draftStore.getComposerDraft(settled.draftTarget)?.nativeInstanceId)
          await flushAstreaDraft(settled.draftTarget);
        else flushComposerDraftPersistence();

        if (
          chatViewMountedRef.current &&
          currentRouteThreadKeyRef.current === settled.routeThreadKey
        ) {
          promptRef.current = settled.promptText;
          composerImagesRef.current =
            useComposerDraftStore.getState().getComposerDraft(settled.draftTarget)?.images ?? [];
          composerRef.current?.resetCursorState({
            prompt: settled.promptText,
            cursor: collapseExpandedComposerCursor(settled.promptText, settled.promptText.length),
            detectTrigger: false,
          });
          scheduleComposerFocus();
        }
      } finally {
        if (!transferredRevertedImages) {
          for (const image of settled.images) {
            revokeBlobPreviewUrl(image.previewUrl);
          }
        }
        setIsRevertingCheckpoint(false);
      }
    })();
  }, [
    pendingRevert,
    pendingRevertThread,
    persistFollowUpQueues,
    releaseServerEditHold,
    scheduleComposerFocus,
    setFollowUpQueueByThreadId,
    setThreadError,
    uiLocale,
    updateManualStopBarrier,
  ]);

  const persistQueueEditor = () => {
    if (useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.nativeInstanceId) {
      void flushAstreaDraft(composerDraftTarget);
      return;
    }
    if (!flushComposerDraftPersistence())
      toastManager.add({
        type: "error",
        title: uiText("Your restored draft could not be saved", undefined, undefined, uiLocale),
        description: uiText(
          "Keep this page open and free browser storage before reloading.",
          undefined,
          undefined,
          uiLocale,
        ),
      });
  };

  const finishQueueEditing = (retainImages: boolean, acknowledged = false) => {
    if (!acknowledged && (sendInFlightRef.current || queueDispatchInFlightRef.current)) return;
    const store = useComposerDraftStore.getState();
    const edit = store.getComposerDraft(composerDraftTarget);
    if (!edit?.queueEditingItemId || edit.queueEditingItemId !== queueEditingItemId) return;
    const held = editingServerFollowUpRef.current;
    if (
      held &&
      held.environmentId === environmentId &&
      held.threadId === threadId &&
      held.itemId === edit.queueEditingItemId
    ) {
      editingServerFollowUpRef.current = null;
      releaseServerEditHold(held);
    }
    store.finishQueueEdit(composerDraftTarget, retainImages);
    persistQueueEditor();
    if (!chatViewMountedRef.current || currentRouteThreadKeyRef.current !== routeThreadKey) return;
    const restored = store.getComposerDraft(composerDraftTarget);
    promptRef.current = restored?.prompt ?? "";
    composerImagesRef.current = restored?.images ?? [];
    composerRef.current?.resetCursorState({ prompt: promptRef.current });
    scheduleComposerFocus();
  };

  const onSaveQueueEdit = async () => {
    if (
      !activeThread ||
      !queueEditingItemId ||
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current
    )
      return;
    const composerSnapshot = readComposerSnapshotForDispatch();
    if (!composerSnapshot) return;
    const editOwner = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget)?.queueEditingOwner;
    if (!editOwner) return;
    // Prepare before saving to either the native or ordinary follow-up queue.
    const snapshot = await prepareSnapshotCafeSecrets(composerSnapshot);
    if (
      !snapshot ||
      (!snapshot.promptText.trim() && snapshot.images.length === 0 && snapshot.files.length === 0)
    )
      return;
    if (parseComposerCompactionCommand(snapshot.provider, snapshot.promptText) !== null) {
      setThreadError(
        activeThread.id,
        uiText(
          "Run /compact directly after the current turn finishes; compaction commands cannot be queued.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    // Save owns this exact editor, never whichever edit is active when the
    // server responds. Verify the handle and the store still name the same
    // payload after asynchronous secret preparation, including attachments.
    const savedEdit = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    if (
      !chatViewMountedRef.current ||
      currentRouteThreadKeyRef.current !== routeThreadKey ||
      !savedEdit ||
      savedEdit.queueEditingOwner !== editOwner ||
      savedEdit.queueEditingItemId !== queueEditingItemId ||
      savedEdit.prompt !== snapshot.promptText ||
      savedEdit.images.length !== snapshot.images.length ||
      savedEdit.images.some((image, index) => image !== snapshot.images[index]) ||
      savedEdit.files.length !== snapshot.files.length ||
      savedEdit.files.some((file, index) => file.attachment !== snapshot.files[index]) ||
      sendInFlightRef.current ||
      queueDispatchInFlightRef.current
    )
      return;
    const sameSavedEdit = (current: ComposerThreadDraftState | null) =>
      current !== null &&
      sameComposerContent(current, savedEdit) &&
      current.activeProvider === savedEdit.activeProvider &&
      current.modelSelectionByProvider === savedEdit.modelSelectionByProvider;
    const editingServerTarget = isServerFollowUpQueue
      ? serverFollowUpItemById.get(queueEditingItemId)
      : undefined;
    // Reacquiring a hold cannot prove which revision the user actually
    // opened. Never fall through to a local item when a server row vanishes.
    const expectedRevision = savedEdit.queueEditingRevision;
    if (
      expectedRevision !== editingServerTarget?.revision ||
      (isServerFollowUpQueue && !editingServerTarget)
    ) {
      setThreadError(
        activeThread.id,
        uiText(
          "This queued message may have changed. Copy your edits, cancel, and reopen the message before saving.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    if (editingServerTarget && expectedRevision !== undefined) {
      const api = readEnvironmentApi(activeThread.environmentId);
      if (!api) return;
      setSendInFlight(true);
      let updated = false;
      try {
        const attachments = await buildServerFollowUpUpdateAttachments(
          snapshot.images,
          snapshot.files,
          snapshot.provider === "axiom" || snapshot.astreaContentScope ? undefined : routeThreadRef,
        );
        await api.orchestration.dispatchCommand({
          type: "thread.follow-up.update",
          ...(snapshot.astreaContentScope
            ? { astreaContentScope: snapshot.astreaContentScope }
            : {}),
          commandId: newCommandId(),
          threadId: activeThread.id,
          itemId: editingServerTarget.id,
          expectedRevision,
          promptText: snapshot.promptText,
          attachments,
          modelSelection: snapshot.modelSelection,
          ...(snapshot.deliveryPriority !== undefined
            ? { deliveryPriority: snapshot.deliveryPriority }
            : {}),
          ...(snapshot.axiomWebEnabled !== undefined
            ? { axiomWebEnabled: snapshot.axiomWebEnabled }
            : {}),
          ...(snapshot.axiomCommand !== undefined ? { axiomCommand: snapshot.axiomCommand } : {}),
          ...(snapshot.axiomMcpRevision !== undefined
            ? { axiomMcpRevision: snapshot.axiomMcpRevision }
            : {}),
          runtimeMode: snapshot.runtimeMode,
          interactionMode: snapshot.interactionMode,
          updatedAt: new Date().toISOString(),
        });
        updated = true;
      } catch (error) {
        if (
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)
            ?.queueEditingOwner !== editOwner
        )
          return;
        setThreadError(
          activeThread.id,
          describeSendFailureMessage(
            error,
            uiText("Failed to save queued message.", undefined, undefined, uiLocale),
          ),
        );
      } finally {
        setSendInFlight(false);
      }
      if (updated) {
        const store = useComposerDraftStore.getState();
        const currentEdit = store.getComposerDraft(composerDraftTarget);
        if (
          !currentEdit ||
          currentEdit.queueEditingOwner !== editOwner ||
          currentEdit.queueEditingItemId !== queueEditingItemId ||
          currentEdit.queueEditingRevision !== expectedRevision
        )
          return;
        if (sameSavedEdit(currentEdit)) {
          setThreadError(activeThread.id, null);
          // Server attachments now have their own storage. Retire only this
          // edit's local previews and recover its previously parked draft.
          finishQueueEditing(false, true);
        } else {
          // The server decider advances exactly one revision on an accepted
          // update. Preserve later keystrokes, attachments and the backup.
          // A second explicit Save compares against this ACK, never against
          // an arbitrary newer version advertised by another client.
          store.advanceQueueEditingRevision(
            composerDraftTarget,
            queueEditingItemId,
            expectedRevision,
            expectedRevision + 1,
          );
          persistQueueEditor();
        }
      }
      return;
    }
    const current = followUpQueueByThreadIdRef.current[activeThread.id] ?? [];
    if (
      !current.some(
        (item) =>
          item.id === queueEditingItemId &&
          !item.automaticSteerRetry &&
          item.dispatchState !== "claimed",
      ) ||
      activeThread.messages.some((message) => message.id === queueEditingItemId)
    ) {
      setThreadError(
        activeThread.id,
        uiText(
          "This queued message is no longer pending. Cancel editing to restore your previous draft.",
          undefined,
          undefined,
          uiLocale,
        ),
      );
      return;
    }
    const original = current.find((item) => item.id === queueEditingItemId)!;
    const replacement: FollowUpQueueItem = {
      ...original,
      ...snapshot,
      blockedReason: null,
      dispatchState: "pending",
    };
    setSendInFlight(true);
    const saved = await queuePersistence.replacePending(original, replacement);
    setSendInFlight(false);
    if (!saved.ok) {
      setThreadError(activeThread.id, saved.error);
      return;
    }
    // A local queue keeps object URLs, so give it independent previews even
    // when the editor has changed or been replaced during persistence.
    const stored = { ...replacement, images: replacement.images.map(cloneComposerImageForRetry) };
    revokeQueuedFollowUpPreviewUrls(original);
    setFollowUpQueueByThreadId((latest) => ({
      ...latest,
      [activeThread.id]: (latest[activeThread.id] ?? []).map((item) =>
        item.id === queueEditingItemId && item.dispatchState !== "claimed" ? stored : item,
      ),
    }));
    if (sameSavedEdit(useComposerDraftStore.getState().getComposerDraft(composerDraftTarget))) {
      finishQueueEditing(false, true);
    }
  };

  const onClearFollowUpQueue = () => {
    if (!activeThreadId) return;
    if (queueEditingItemId || sendInFlightRef.current || queueDispatchInFlightRef.current) return;
    const current = followUpQueueByThreadIdRef.current[activeThreadId] ?? EMPTY_FOLLOW_UP_QUEUE;
    for (const item of current) {
      if (!item.automaticSteerRetry) {
        const scope = {
          environmentId: item.environmentId,
          threadId: item.threadId,
          itemId: item.id,
        };
        const removed = item.claimedDispatch
          ? queuePersistence.settleClaim({ ...scope, ...item.claimedDispatch })
          : queuePersistence.removePending(scope);
        if (!removed.ok) {
          setThreadError(activeThreadId, removed.error);
          continue;
        }
      }
      removeFollowUpQueueItem(activeThreadId, item.id, true);
    }
    if (isServerFollowUpQueue && activeThread && serverFollowUpItems.length > 0) {
      const api = readEnvironmentApi(activeThread.environmentId);
      if (!api) return;
      setQueueDispatchInFlight(true);
      void api.orchestration
        .dispatchCommand({
          type: "thread.follow-up.clear",
          commandId: newCommandId(),
          threadId: activeThread.id,
          clearedAt: new Date().toISOString(),
        })
        .then(
          () => {
            setThreadError(activeThread.id, null);
          },
          (error) => {
            setThreadError(
              activeThread.id,
              describeSendFailureMessage(
                error,
                uiText("Failed to clear follow-up queue.", undefined, undefined, uiLocale),
              ),
            );
          },
        )
        .finally(() => {
          setQueueDispatchInFlight(false);
        });
    }
  };

  const onResumeFollowUpQueue = () => {
    if (!activeThread || !isServerFollowUpQueue || sendInFlightRef.current) return;
    const api = readEnvironmentApi(activeThread.environmentId);
    if (!api) return;
    updateManualStopBarrier(activeThread.id, null);
    void api.orchestration
      .dispatchCommand({
        type: "thread.follow-up.resume",
        commandId: newCommandId(),
        threadId: activeThread.id,
        resumedAt: new Date().toISOString(),
      })
      .then(
        () => {
          setThreadError(activeThread.id, null);
        },
        (error) => {
          setThreadError(
            activeThread.id,
            describeSendFailureMessage(
              error,
              uiText("Failed to resume follow-up queue.", undefined, undefined, uiLocale),
            ),
          );
        },
      );
  };

  useEffect(() => {
    if (
      !isServerFollowUpQueue ||
      !serverThreadDetailHydrated ||
      !activeThreadId ||
      !queueEditingItemId
    ) {
      return;
    }
    const api = readEnvironmentApi(environmentId);
    if (!api?.orchestration.setFollowUpEditHold) {
      return;
    }
    const itemId = FollowUpQueueItemId.make(queueEditingItemId);
    const alreadyHeld =
      editingServerFollowUpRef.current?.environmentId === environmentId &&
      editingServerFollowUpRef.current.threadId === activeThreadId &&
      editingServerFollowUpRef.current.itemId === itemId;
    if (!alreadyHeld) {
      const currentThread = selectThreadByRef(
        useStore.getState(),
        scopeThreadRef(environmentId, activeThreadId),
      );
      const serverItem = currentThread?.queuedFollowUps?.find((entry) => entry.id === itemId);
      if (serverItem) {
        editingServerFollowUpRef.current = {
          environmentId,
          threadId: activeThreadId,
          itemId,
        };
        void api.orchestration
          .setFollowUpEditHold({ threadId: activeThreadId, itemId })
          .catch(() => undefined);
      }
    }
    const heartbeatId = window.setInterval(() => {
      const held = editingServerFollowUpRef.current;
      if (
        !held ||
        held.environmentId !== environmentId ||
        held.threadId !== activeThreadId ||
        held.itemId !== itemId
      ) {
        return;
      }
      void readEnvironmentApi(environmentId)
        ?.orchestration.setFollowUpEditHold?.({ threadId: activeThreadId, itemId })
        .catch(() => undefined);
    }, 20_000);
    return () => {
      window.clearInterval(heartbeatId);
      const held = editingServerFollowUpRef.current;
      if (
        held &&
        held.environmentId === environmentId &&
        held.threadId === activeThreadId &&
        held.itemId === itemId
      ) {
        editingServerFollowUpRef.current = null;
        releaseServerEditHold(held);
      }
    };
  }, [
    isServerFollowUpQueue,
    serverThreadDetailHydrated,
    environmentId,
    activeThreadId,
    queueEditingItemId,
    releaseServerEditHold,
  ]);

  useEffect(() => {
    if (
      !isServerFollowUpQueue ||
      !serverThreadDetailHydrated ||
      !activeThreadId ||
      threadRevertProvider === "axiom" ||
      selectedProvider === "axiom" ||
      migratedLegacyQueueKeysRef.current.has(routeThreadKey)
    ) {
      return;
    }
    const targetEnvironmentId = environmentId;
    const targetThreadId = activeThreadId;
    const targetRouteKey = routeThreadKey;
    const loaded = queuePersistence.load(targetEnvironmentId);
    if (!loaded.ok) return;
    const pendingForThread = loaded.value.pending.filter(
      (item) =>
        item.threadId === targetThreadId &&
        !followUpQueueByThreadIdRef.current[targetThreadId]?.some(
          (entry) => entry.id === item.id && entry.automaticSteerRetry,
        ),
    );
    if (pendingForThread.length === 0) {
      migratedLegacyQueueKeysRef.current.add(targetRouteKey);
      return;
    }

    const api = readEnvironmentApi(targetEnvironmentId);
    if (!api) return;
    migratedLegacyQueueKeysRef.current.add(targetRouteKey);
    let cancelled = false;

    void (async () => {
      let completedAll = true;
      for (const item of pendingForThread) {
        if (cancelled) {
          completedAll = false;
          break;
        }
        const latestThread = selectThreadByRef(
          useStore.getState(),
          scopeThreadRef(targetEnvironmentId, targetThreadId),
        );
        if (!latestThread) {
          completedAll = false;
          break;
        }
        const alreadyOnServer =
          latestThread.messages.some((message) => message.id === MessageId.make(item.id)) ||
          latestThread.queuedFollowUps?.some((queued) => queued.id === item.id);
        if (alreadyOnServer) {
          queuePersistence.removePending({
            environmentId: targetEnvironmentId,
            threadId: targetThreadId,
            itemId: item.id,
          });
          removeFollowUpQueueItem(targetThreadId, item.id, false);
          continue;
        }
        if (parseComposerCompactionCommand(item.provider, item.promptText) !== null) {
          queuePersistence.removePending({
            environmentId: targetEnvironmentId,
            threadId: targetThreadId,
            itemId: item.id,
          });
          removeFollowUpQueueItem(targetThreadId, item.id, false);
          continue;
        }
        try {
          const images = item.images.map(cloneComposerImageForRetry);
          const attachments = await buildAttachmentsForSnapshot(
            { ...item, images },
            scopeThreadRef(targetEnvironmentId, targetThreadId),
          );
          if (cancelled) {
            completedAll = false;
            break;
          }
          await api.orchestration.dispatchCommand({
            type: "thread.follow-up.enqueue",
            commandId: CommandId.make(
              `migrate-follow-up:${targetEnvironmentId}:${targetThreadId}:${item.id}`,
            ),
            threadId: targetThreadId,
            itemId: FollowUpQueueItemId.make(item.id),
            promptText: item.promptText,
            attachments,
            modelSelection: item.modelSelection,
            ...(item.deliveryPriority !== undefined
              ? { deliveryPriority: item.deliveryPriority }
              : {}),
            ...(item.axiomWebEnabled !== undefined
              ? { axiomWebEnabled: item.axiomWebEnabled }
              : {}),
            ...(item.axiomCommand !== undefined ? { axiomCommand: item.axiomCommand } : {}),
            ...(item.axiomMcpRevision !== undefined
              ? { axiomMcpRevision: item.axiomMcpRevision }
              : {}),
            runtimeMode: item.runtimeMode,
            interactionMode: item.interactionMode,
            ...(item.blockedReason !== null
              ? { blockedCode: "review-before-send" as const, blockedReason: item.blockedReason }
              : {}),
            createdAt: item.queuedAt,
          });
          queuePersistence.removePending({
            environmentId: targetEnvironmentId,
            threadId: targetThreadId,
            itemId: item.id,
          });
          removeFollowUpQueueItem(targetThreadId, item.id, false);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (msg.includes("already exists")) {
            queuePersistence.removePending({
              environmentId: targetEnvironmentId,
              threadId: targetThreadId,
              itemId: item.id,
            });
            removeFollowUpQueueItem(targetThreadId, item.id, false);
          } else {
            completedAll = false;
          }
        }
      }
      if (!completedAll) {
        migratedLegacyQueueKeysRef.current.delete(targetRouteKey);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    isServerFollowUpQueue,
    serverThreadDetailHydrated,
    environmentId,
    activeThreadId,
    routeThreadKey,
    queuePersistence,
    followUpQueueByThreadIdRef,
    removeFollowUpQueueItem,
  ]);

  const tryDispatchNextQueuedFollowUp = useCallback(
    (source = "state-change") => {
      const queuesByThreadId = followUpQueueByThreadIdRef.current;
      const queuedCount = Object.values(queuesByThreadId).reduce(
        (total, items) => total + items.length,
        0,
      );
      if (queuedCount === 0) {
        recordFollowUpQueueDebugAttempt(source, "queue-empty");
        return false;
      }

      const candidate = selectQueuedFollowUpDispatchCandidate<ThreadId, FollowUpQueueItem>({
        queuesByThreadId,
        preferredThreadId: activeThreadId,
        canStart: ({ item, queueLength }) => {
          const primaryConfig = getServerConfig();
          const itemCapabilities =
            primaryConfig?.environment.environmentId === item.environmentId
              ? primaryConfig.environment.capabilities
              : readWorkspaceEnvironmentDescriptor(item.environmentId)?.capabilities;
          if (!item.automaticSteerRetry && supportsServerFollowUpQueue(itemCapabilities)) {
            return false;
          }
          if (!ownsQueuedThread(item.environmentId, item.threadId)) return false;
          if (sendInFlightByThread.get(item.threadId)?.current) return false;
          if (item.dispatchState === "claimed") return false;
          if (
            useComposerDraftStore
              .getState()
              .getComposerDraft(scopeThreadRef(item.environmentId, item.threadId))
              ?.queueEditingItemId
          )
            return false;
          const queuedThread = resolveQueuedFollowUpThread(item);
          if (!queuedThread) {
            return false;
          }
          const queuedPhase = resolveFollowUpQueuePhase({
            phase: derivePhase(queuedThread.session),
            latestTurn: queuedThread.latestTurn,
            activeTurnId: queuedThread.session?.activeTurnId ?? null,
            sessionUpdatedAt: queuedThread.session?.updatedAt ?? null,
          });
          return canAutoStartQueuedFollowUpTurn({
            queueLength,
            firstItemBlocked: item.blockedReason != null,
            isWorking: queuedPhase === "running",
            isConnecting: queuedPhase === "connecting",
            isEnvironmentUnavailable: isThreadEnvironmentUnavailable(queuedThread),
            isDispatchInFlight:
              queueDispatchInFlightRef.current ||
              queuedFollowUpPendingDispatchByThreadIdRef.current[item.threadId] !== undefined,
            manualStopBarrierActive:
              manualStopBarrierByThreadIdRef.current[item.threadId] !== undefined,
          });
        },
      });
      if (!candidate) {
        recordFollowUpQueueDebugAttempt(source, "no-dispatchable-queued-thread");
        return false;
      }
      const dispatchFollowUpTurnStart = dispatchFollowUpTurnStartRef.current;
      if (dispatchFollowUpTurnStart === null) {
        recordFollowUpQueueDebugAttempt(source, "dispatch-ref-missing", {
          threadId: candidate.threadId,
          itemId: candidate.item.id,
        });
        return false;
      }
      recordFollowUpQueueDebugAttempt(source, "dispatch-started", {
        threadId: candidate.threadId,
        itemId: candidate.item.id,
      });
      void dispatchFollowUpTurnStart(candidate.item);
      return true;
    },
    [
      activeThreadId,
      isThreadEnvironmentUnavailable,
      recordFollowUpQueueDebugAttempt,
      resolveQueuedFollowUpThread,
      ownsQueuedThread,
      sendInFlightByThread,
      followUpQueueByThreadIdRef,
      queuedFollowUpPendingDispatchByThreadIdRef,
      queueDispatchInFlightRef,
      manualStopBarrierByThreadIdRef,
    ],
  );

  useEffect(() => {
    tryDispatchNextQueuedFollowUp();
  }, [
    watchedQueueAndSteerThreads,
    dispatchGateRevision,
    followUpQueueByThreadId,
    queuedFollowUpPendingDispatchByThreadId,
    tryDispatchNextQueuedFollowUp,
    queueOwnershipRevision,
  ]);

  useEffect(() => {
    if (totalFollowUpQueueLength === 0) {
      return;
    }
    const intervalId = window.setInterval(() => {
      tryDispatchNextQueuedFollowUp("watchdog");
    }, FOLLOW_UP_QUEUE_WATCHDOG_INTERVAL_MS);
    return () => window.clearInterval(intervalId);
  }, [totalFollowUpQueueLength, tryDispatchNextQueuedFollowUp]);

  const onInterrupt = async () => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread || activeEnvironmentUnavailable) return;
    const stopKey = scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id));
    if (stopInFlightThreads.has(stopKey)) return;
    // Use canonical state at the actual click boundary, not a stale failed-root
    // notice. A terminal root has nothing to interrupt: stopping that context
    // closes its independently running children and durably cancels recovery.
    // Ordinary active-root Stop retains the existing interrupt command.
    const currentThread = selectThreadByRef(
      useStore.getState(),
      scopeThreadRef(activeThread.environmentId, activeThread.id),
    );
    if (!currentThread || isThreadEnvironmentUnavailable(currentThread)) return;
    const priorStop = acceptedPreparationStopsRef.current.get(stopKey);
    if (priorStop && samePreparationStopIntent(priorStop, currentThread)) return;
    const preparationCommand = preparationOwner
      ? preparationStopCommand(preparationOwner, currentThread)
      : null;
    if (preparationOwner && preparationCommand === null) return;
    const openingCommand =
      !preparationOwner && connectingOwner
        ? connectingStopCommand(connectingOwner, currentThread)
        : null;
    if (!preparationOwner && connectingOwner && openingCommand === null) return;
    const backgroundCommand =
      !preparationOwner && !connectingOwner && !hasRecoveryStop && backgroundStopOwner
        ? backgroundWorkStopCommand(
            backgroundStopOwner,
            currentThread,
            selectSidebarThreadSummaryByRef(
              useStore.getState(),
              scopeThreadRef(currentThread.environmentId, currentThread.id),
            )?.liveWork,
          )
        : null;
    if (
      !preparationOwner &&
      !connectingOwner &&
      !hasRecoveryStop &&
      backgroundStopOwner &&
      backgroundCommand === null
    )
      return;
    const stopRecoveryContext =
      deriveCodexRecoveryPresentation({
        thread: currentThread,
        activities: currentThread.activities,
        activeSubagents: uiPresentation.deriveActiveSubagentWorkEntries(
          currentThread.activities,
          null,
          {
            liveWork: selectSidebarThreadSummaryByRef(
              useStore.getState(),
              scopeThreadRef(currentThread.environmentId, currentThread.id),
            )?.liveWork,
            runtimeSession: currentThread.session
              ? {
                  subagentRuntimeId: currentThread.session.subagentRuntimeId,
                  orchestrationStatus: currentThread.session.orchestrationStatus,
                }
              : null,
          },
        ),
      }) !== null;
    if (!preparationOwner && !connectingOwner && codexRecovery !== null) {
      // A click rendered for a ready recovery cannot adopt a replacement owner.
      // If its own root was accepted in the meantime, use ordinary interrupt.
      const shown = activeThread.session;
      const current = currentThread.session;
      if (
        !shown?.providerInstanceId ||
        !shown.subagentRuntimeId ||
        !current ||
        current.provider !== shown.provider ||
        current.providerInstanceId !== shown.providerInstanceId ||
        current.subagentRuntimeId !== shown.subagentRuntimeId ||
        (!stopRecoveryContext &&
          !(current.status === "running" && current.activeTurnId !== undefined))
      )
        return;
    }
    const turnId = currentThread.session?.activeTurnId ?? undefined;
    updateManualStopBarrier(activeThread.id, {
      threadId: activeThread.id,
      interruptedTurnId: turnId ?? currentThread.latestTurn?.turnId ?? null,
      requestedAt: new Date().toISOString(),
    });
    armPendingSteerInterruptRecovery(currentThread);
    const stopCommandId = newCommandId();
    stopInFlightThreads.add(stopKey);
    setStopReservations((current) => ({ ...current, [stopKey]: stopCommandId }));
    try {
      await api.orchestration.dispatchCommand(
        preparationCommand === "session-stop" ||
          openingCommand === "session-stop" ||
          backgroundCommand === "session-stop" ||
          (openingCommand === null && stopRecoveryContext)
          ? {
              type: "thread.session.stop",
              commandId: stopCommandId,
              threadId: activeThread.id,
              createdAt: new Date().toISOString(),
            }
          : {
              type: "thread.turn.interrupt",
              commandId: stopCommandId,
              threadId: activeThread.id,
              ...(turnId !== undefined ? { turnId } : {}),
              createdAt: new Date().toISOString(),
            },
      );
      // ACK proves accepted durable Stop intent, not native exit. A late ACK
      // cannot fence a different intent or replaced current chat.
      if (preparationOwner) {
        const current = selectThreadByRef(
          useStore.getState(),
          scopeThreadRef(preparationOwner.environmentId, preparationOwner.threadId),
        );
        setAcceptedPreparationStops((reservations) => {
          if (!reservations.has(stopKey) && reservations.size >= 256) return reservations;
          return acceptPreparationStop(reservations, stopKey, preparationOwner, current);
        });
      }
    } catch (error) {
      updatePendingSteerInterruptRecoveries((current) => {
        if (!(activeThread.id in current)) {
          return current;
        }
        const next = { ...current };
        delete next[activeThread.id];
        return next;
      });
      setThreadError(
        activeThread.id,
        describeSendFailureMessage(
          error,
          uiText("Failed to interrupt active turn.", undefined, undefined, uiLocale),
        ),
      );
    } finally {
      setStopReservations((current) => {
        if (current[stopKey] !== stopCommandId) return current;
        stopInFlightThreads.delete(stopKey);
        return finishStopReservation(current, stopKey, stopCommandId);
      });
    }
  };

  const onRespondToApproval = useCallback(
    async (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThreadId) return;

      setRespondingRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      await api.orchestration
        .dispatchCommand({
          type: "thread.approval.respond",
          commandId: newCommandId(),
          threadId: activeThreadId,
          requestId,
          decision,
          createdAt: new Date().toISOString(),
        })
        .catch((err: unknown) => {
          setThreadError(
            activeThreadId,
            describeSendFailureMessage(
              err,
              uiText("Failed to submit approval decision.", undefined, undefined, uiLocale),
            ),
          );
        });
      setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
    },
    [activeThreadId, environmentId, setThreadError, uiLocale],
  );

  const readCurrentPendingUserInput = useCallback(
    (requestId: ApprovalRequestId) => {
      const owner = activePendingUserInputOwnerRef.current;
      if (
        !activeThreadId ||
        owner.environmentId !== environmentId ||
        owner.threadId !== activeThreadId ||
        owner.prompt?.requestId !== requestId
      )
        return null;
      // A canonical resolution or replacement can arrive before React renders
      // its new card. Recheck the store at the actual native action boundary.
      const thread = selectThreadByRef(
        useStore.getState(),
        scopeThreadRef(environmentId, activeThreadId),
      );
      const current = thread ? derivePendingUserInputs(thread.activities)[0] : undefined;
      return current?.requestId === requestId && current.createdAt === owner.prompt.createdAt
        ? current
        : null;
    },
    [activeThreadId, environmentId],
  );

  const onRespondToUserInput = useCallback(
    async (requestId: ApprovalRequestId, response: PendingUserInputResponse) => {
      const api = readEnvironmentApi(environmentId);
      const current = readCurrentPendingUserInput(requestId);
      if (!api || !activeThreadId || !current || current.interaction) return;
      if (response.unanswered && current.supportsUnanswered !== true) return;
      const key = JSON.stringify([environmentId, activeThreadId, requestId, current.createdAt]);
      if (userInputResponsesInFlightRef.current.has(key)) return;
      userInputResponsesInFlightRef.current.add(key);

      setRespondingUserInputRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      try {
        const threadRef = scopeThreadRef(environmentId, activeThreadId);
        const source = selectThreadByRef(useStore.getState(), threadRef);
        if (!source) return;
        const session = source.session;
        const instanceId = session?.providerInstanceId ?? source.modelSelection.instanceId;
        const editOwner = userInputEditOwnerRef.current;
        const stopGeneration = manualStopGenerationByThreadIdRef.current[activeThreadId] ?? 0;
        const capturedRoute = routeThreadKey;
        const isCurrent = () => {
          const next = selectThreadByRef(useStore.getState(), threadRef);
          const prompt = readCurrentPendingUserInput(requestId);
          return (
            chatViewMountedRef.current &&
            currentRouteThreadKeyRef.current === capturedRoute &&
            readEnvironmentApi(environmentId) === api &&
            userInputEditOwnerRef.current === editOwner &&
            (manualStopGenerationByThreadIdRef.current[activeThreadId] ?? 0) === stopGeneration &&
            prompt?.createdAt === current.createdAt &&
            next?.session?.provider === session?.provider &&
            (next?.session?.providerInstanceId ?? next?.modelSelection.instanceId) === instanceId &&
            next?.session?.subagentRuntimeId === session?.subagentRuntimeId &&
            next?.session?.createdAt === session?.createdAt
          );
        };
        const prepared = await prepareCafeSecretAnswersForSend({
          environmentId,
          threadId: activeThreadId,
          instanceId,
          driver: session?.provider ?? "",
          answers: response.answers,
          isCurrent,
        });
        if (!isCurrent()) return;
        if (!prepared.ok) {
          if (!("cancelled" in prepared)) {
            const questionIndex = current.questions.findIndex(
              (question) => question.id === prepared.questionId,
            );
            if (questionIndex >= 0)
              setPendingUserInputQuestionIndexByRequestId((existing) => ({
                ...existing,
                [requestId]: questionIndex,
              }));
            const text = prepared.questionId ? response.answers[prepared.questionId] : undefined;
            const customAnswer = prepared.questionId
              ? pendingUserInputSecretDraftsRef.current[requestId]?.[prepared.questionId]
                  ?.customAnswer
              : undefined;
            const reportedText =
              typeof customAnswer === "string" && customAnswer.length > 0
                ? customAnswer
                : typeof text === "string"
                  ? text
                  : undefined;
            if (reportedText !== undefined)
              composerRef.current?.reportCafeSecretIssue(prepared.issue, reportedText);
            else setThreadError(activeThreadId, cafeSecretIssueMessage(prepared.issue, uiLocale));
          }
          return;
        }
        await api.orchestration.dispatchCommand({
          type: "thread.user-input.respond",
          commandId: newCommandId(),
          threadId: activeThreadId,
          requestId,
          answers: prepared.answers,
          ...(response.unanswered ? { unanswered: response.unanswered } : {}),
          createdAt: new Date().toISOString(),
        });
      } catch (err: unknown) {
        setThreadError(
          activeThreadId,
          describeSendFailureMessage(
            err,
            uiText("Failed to submit user input.", undefined, undefined, uiLocale),
          ),
        );
      } finally {
        userInputResponsesInFlightRef.current.delete(key);
        setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
      }
    },
    [
      activeThreadId,
      composerRef,
      environmentId,
      readCurrentPendingUserInput,
      routeThreadKey,
      setThreadError,
      uiLocale,
    ],
  );

  // MCP answers can contain credentials. Send only through the authenticated
  // live callback transport, never the durable orchestration command ledger.
  const onRespondToInteraction = useCallback(
    async (requestId: ApprovalRequestId, response: ProviderInteractionResponse) => {
      const api = readEnvironmentApi(environmentId);
      if (!activeThreadId || !api?.providerInteractions) {
        throw new Error("Private provider interactions are unavailable.");
      }
      await api.providerInteractions.respond({ threadId: activeThreadId, requestId, response });
    },
    [activeThreadId, environmentId],
  );

  const onResolveInteractionUrl = useCallback(
    async (requestId: ApprovalRequestId) => {
      const api = readEnvironmentApi(environmentId);
      if (!activeThreadId || !api?.providerInteractions) {
        throw new Error("Private provider interactions are unavailable.");
      }
      return api.providerInteractions.resolveUrl({ threadId: activeThreadId, requestId });
    },
    [activeThreadId, environmentId],
  );

  const onSnoozeActivePendingUserInput = useCallback(() => {
    const requestId = activePendingUserInput?.requestId;
    const api = readEnvironmentApi(environmentId);
    if (!requestId || !activeThreadId || !api || activePendingUserInput.isBlocking) {
      return;
    }
    const requestKey = String(requestId);
    if (snoozedUserInputRequestIdsRef.current.has(requestKey)) {
      return;
    }

    snoozedUserInputRequestIdsRef.current.add(requestKey);
    setSnoozedUserInputRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    void api.orchestration
      .dispatchCommand({
        type: "thread.user-input.snooze",
        commandId: newCommandId(),
        threadId: activeThreadId,
        requestId,
        createdAt: new Date().toISOString(),
      })
      .catch(() => {
        // The request may have auto-resolved before the command reached the
        // provider. Remove the optimistic marker so a still-live request can
        // retry on the next interaction; stale requests disappear via events.
        snoozedUserInputRequestIdsRef.current.delete(requestKey);
        setSnoozedUserInputRequestIds((existing) =>
          existing.filter((candidate) => candidate !== requestId),
        );
      });
  }, [activePendingUserInput, activeThreadId, environmentId]);

  const setActivePendingUserInputQuestionIndex = useCallback(
    (nextQuestionIndex: number) => {
      if (!activePendingUserInput) {
        return;
      }
      userInputEditOwnerRef.current = {};
      onSnoozeActivePendingUserInput();
      setPendingUserInputQuestionIndexByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: nextQuestionIndex,
      }));
    },
    [activePendingUserInput, onSnoozeActivePendingUserInput],
  );

  const onSelectActivePendingUserInputOption = useCallback(
    (questionId: string, optionLabel: string) => {
      if (!activePendingUserInput) {
        return;
      }
      userInputEditOwnerRef.current = {};
      onSnoozeActivePendingUserInput();
      setPendingUserInputAnswersByRequestId((existing) => {
        const question =
          (activePendingProgress?.activeQuestion?.id === questionId
            ? activePendingProgress.activeQuestion
            : undefined) ??
          activePendingUserInput.questions.find((entry) => entry.id === questionId);
        if (!question) {
          return existing;
        }

        return {
          ...existing,
          [activePendingUserInput.requestId]: {
            ...existing[activePendingUserInput.requestId],
            [questionId]: togglePendingUserInputOptionSelection(
              question,
              existing[activePendingUserInput.requestId]?.[questionId],
              optionLabel,
            ),
          },
        };
      });
      promptRef.current = "";
      readComposerHandle(composerRef)?.resetCursorState({ cursor: 0 });
    },
    [
      activePendingProgress?.activeQuestion,
      activePendingUserInput,
      composerRef,
      onSnoozeActivePendingUserInput,
    ],
  );

  const onChangeActivePendingUserInputCustomAnswer = useCallback(
    (
      questionId: string,
      value: string,
      nextCursor: number,
      expandedCursor: number,
      _cursorAdjacentToMention: boolean,
    ) => {
      if (!activePendingUserInput) {
        return;
      }
      // Lexical reports selection/blur changes through this callback too.
      // Only a changed answer withdraws an in-flight secret preparation.
      if (
        value !==
        (pendingUserInputSecretDraftsRef.current[activePendingUserInput.requestId]?.[questionId]
          ?.customAnswer ?? "")
      )
        userInputEditOwnerRef.current = {};
      onSnoozeActivePendingUserInput();
      promptRef.current = value;
      setPendingUserInputAnswersByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: {
          ...existing[activePendingUserInput.requestId],
          [questionId]: setPendingUserInputCustomAnswer(
            existing[activePendingUserInput.requestId]?.[questionId],
            value,
          ),
        },
      }));
      const snapshot = readComposerHandle(composerRef)?.readSnapshot();
      if (
        snapshot?.value !== value ||
        snapshot.cursor !== nextCursor ||
        snapshot.expandedCursor !== expandedCursor
      ) {
        readComposerHandle(composerRef)?.focusAt(nextCursor);
      }
    },
    [activePendingUserInput, composerRef, onSnoozeActivePendingUserInput],
  );

  const onAdvanceActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput || activePendingUserInput.interaction || !activePendingProgress) {
      return;
    }
    onSnoozeActivePendingUserInput();
    if (activePendingProgress.isLastQuestion) {
      if (activePendingResolvedResponse) {
        void onRespondToUserInput(activePendingUserInput.requestId, activePendingResolvedResponse);
      }
      return;
    }
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  }, [
    activePendingProgress,
    activePendingResolvedResponse,
    activePendingUserInput,
    onRespondToUserInput,
    onSnoozeActivePendingUserInput,
    setActivePendingUserInputQuestionIndex,
  ]);

  const onSkipActivePendingUserInputQuestion = useCallback(
    (requestId: ApprovalRequestId, questionId: string) => {
      const current = readCurrentPendingUserInput(requestId);
      if (
        !current ||
        current.interaction ||
        current.supportsUnanswered !== true ||
        activePendingIsResponding ||
        activePendingProgress?.activeQuestion?.id !== questionId
      )
        return;
      const nextAnswers = {
        ...activePendingDraftAnswers,
        [questionId]: skipPendingUserInputQuestion(),
      };
      userInputEditOwnerRef.current = {};
      setPendingUserInputAnswersByRequestId((existing) => ({
        ...existing,
        [requestId]: { ...existing[requestId], [questionId]: skipPendingUserInputQuestion() },
      }));
      if (activePendingProgress.isLastQuestion) {
        const response = buildPendingUserInputResponse(current.questions, nextAnswers, true);
        if (response) void onRespondToUserInput(requestId, response);
      } else {
        setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
      }
    },
    [
      activePendingDraftAnswers,
      activePendingIsResponding,
      activePendingProgress,
      onRespondToUserInput,
      readCurrentPendingUserInput,
      setActivePendingUserInputQuestionIndex,
    ],
  );

  const onDismissActivePendingUserInput = useCallback(
    (requestId: ApprovalRequestId) => {
      const current = readCurrentPendingUserInput(requestId);
      if (
        !current ||
        current.interaction ||
        current.supportsUnanswered !== true ||
        activePendingIsResponding
      )
        return;
      const response = buildPendingUserInputResponse(
        current.questions,
        activePendingDraftAnswers,
        true,
        true,
      );
      if (response) void onRespondToUserInput(requestId, response);
    },
    [
      activePendingDraftAnswers,
      activePendingIsResponding,
      onRespondToUserInput,
      readCurrentPendingUserInput,
    ],
  );

  const onPreviousActivePendingUserInputQuestion = useCallback(() => {
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  }, [activePendingProgress, setActivePendingUserInputQuestionIndex]);

  const onProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string, options?: ModelSelection["options"]) => {
      if (!activeThread) return;
      // Look up the configured instance so model normalization and custom
      // model lookup stay scoped to that exact instance. Unknown instance ids
      // are rejected by returning early; the server remains authoritative too.
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        scheduleComposerFocus();
        return;
      }
      const nextModelSelection: ModelSelection = {
        instanceId,
        model: resolvedModel,
        ...(options !== undefined ? { options } : {}),
      };
      setComposerDraftModelSelection(
        scopeThreadRef(activeThread.environmentId, activeThread.id),
        nextModelSelection,
      );
      setStickyComposerModelSelection(nextModelSelection, activeThread.environmentId);
      scheduleComposerFocus();
    },
    [
      activeThread,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      setStickyComposerModelSelection,
      providerStatuses,
      settings,
    ],
  );
  // Navigation-only shortcuts from provider error guidance. They open this
  // chat's own composer controls (never another Desk pane's) or provider
  // settings; nothing is retried, sent or changed on the person's behalf.
  const onProviderDiagnosticAction = useCallback(
    (action: ProviderDiagnosticAction) => {
      if (action === "provider-settings") {
        void navigate({ to: "/settings/providers" });
        return;
      }
      const composer = readComposerHandle(composerRef);
      if (!composer) return;
      if (action === "model-picker") composer.openModelPicker();
      else composer.openModelOptions();
    },
    [composerRef, navigate],
  );
  const onExpandTimelineImage = useCallback((preview: ExpandedImagePreview) => {
    setExpandedImage(preview);
  }, []);
  const openSubagentDetail = useCallback(
    (workEntry: WorkLogEntry, trigger: HTMLButtonElement) => {
      if (!workEntry.subagent || !activeThread) return;
      selectedSubagentTriggerRef.current = trigger;
      setSelectedSubagent({
        environmentId: activeThread.environmentId,
        threadId: activeThread.id,
        rowId: workEntry.id,
        turnId: workEntry.turnId ?? null,
        workEntry: { ...workEntry, subagent: workEntry.subagent },
      });
    },
    [activeThread],
  );
  const closeSubagentDetail = useCallback(() => {
    const trigger = selectedSubagentTriggerRef.current;
    setSelectedSubagent(null);
    selectedSubagentTriggerRef.current = null;
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected) trigger.focus();
    });
  }, []);
  useEffect(() => {
    // The selected provider child is authorized within one exact Cafe thread.
    // Clear it across navigation before another environment can reuse a
    // provider-native id with unrelated history.
    setSelectedSubagent(null);
    selectedSubagentTriggerRef.current = null;
  }, [activeThread?.environmentId, activeThread?.id]);
  useEffect(() => {
    if (!taskAtriumOpen) return;
    // Atrium is a full-screen navigation surface, not a layer within subagent
    // detail. Clear the thread-local selection without restoring trigger focus
    // so closing Atrium returns to the ordinary conversation and cannot reveal
    // a stale detail panel underneath it.
    setSelectedSubagent(null);
    selectedSubagentTriggerRef.current = null;
  }, [taskAtriumOpen]);
  // Both the Map and the revert handler are read from refs at call-time so
  // the callback reference is fully stable and never busts context identity.
  const revertTurnCountRef = useRef(revertTurnCountByUserMessageId);
  revertTurnCountRef.current = revertTurnCountByUserMessageId;
  const onRevertToTurnCountRef = useRef(onRevertToTurnCount);
  onRevertToTurnCountRef.current = onRevertToTurnCount;
  const onRevertUserMessage = useCallback((messageId: MessageId) => {
    const targetTurnCount = revertTurnCountRef.current.get(messageId);
    if (typeof targetTurnCount !== "number") {
      return;
    }
    void onRevertToTurnCountRef.current({ messageId, turnCount: targetTurnCount });
  }, []);

  const [messageForkSelection, setMessageForkSelection] = useState<{
    environmentId: EnvironmentId;
    threadId: ThreadId;
    instanceId: ProviderInstanceId;
    messageId: MessageId;
  } | null>(null);
  const currentForkOwner = useRef({
    thread: activeThread,
    foreground: pane.active && pane.visible,
    available: false,
  });
  const forkOwnerMounted = useRef(true);
  useEffect(() => {
    forkOwnerMounted.current = true;
    // A closed pane's late acknowledgement has no navigation authority.
    return () => {
      forkOwnerMounted.current = false;
    };
  }, []);
  const isForkingMessage = useMessageForkAdmission((pending) =>
    activeThread
      ? pending.has(messageForkAdmissionKey(activeThread.environmentId, activeThread.id))
      : false,
  );
  const messageForkAvailable =
    isServerThread &&
    activeThread?.session?.provider === "claudeAgent" &&
    activeThread.session.status === "ready" &&
    activeThread.session.providerInstanceId === activeThread.modelSelection.instanceId &&
    !activeEnvironmentUnavailable &&
    !isWorking &&
    latestTurnSettled &&
    !isForkingMessage &&
    activeSubagentEntries.length === 0 &&
    pendingApprovals.length === 0 &&
    pendingUserInputs.length === 0;
  currentForkOwner.current = {
    thread: activeThread,
    foreground: pane.active && pane.visible,
    available: messageForkAvailable,
  };
  const onSelectForkMessage = useCallback((messageId: MessageId) => {
    const { thread, foreground, available } = currentForkOwner.current;
    if (
      !foreground ||
      !available ||
      !thread ||
      thread.session?.provider !== "claudeAgent" ||
      useMessageForkAdmission
        .getState()
        .has(messageForkAdmissionKey(thread.environmentId, thread.id))
    )
      return;
    setMessageForkSelection({
      environmentId: thread.environmentId,
      threadId: thread.id,
      instanceId: thread.modelSelection.instanceId,
      messageId,
    });
  }, []);
  const onForkSelectedMessage = useCallback(
    async (messageId: MessageId) => {
      const selection = messageForkSelection;
      if (!selection || selection.messageId !== messageId)
        throw new Error("Fork selection changed.");
      const sourceRef = scopeThreadRef(selection.environmentId, selection.threadId);
      // Re-read current ownership at the gesture, not the dialog's earlier render.
      // Provider-native validation remains the authority for historical messages.
      const source = selectThreadByRef(useStore.getState(), sourceRef);
      const api = readEnvironmentApi(selection.environmentId);
      const owner = currentForkOwner.current;
      if (
        !forkOwnerMounted.current ||
        !owner.foreground ||
        !owner.available ||
        owner.thread?.id !== selection.threadId ||
        owner.thread.environmentId !== selection.environmentId ||
        !api ||
        !source ||
        source.session?.provider !== "claudeAgent" ||
        source.modelSelection.instanceId !== selection.instanceId ||
        !isLatestTurnSettled(source.latestTurn, source.session)
      )
        throw new Error("Fork source is unavailable.");
      const targetThreadId = newThreadId();
      const release = claimMessageFork(
        messageForkAdmissionKey(selection.environmentId, selection.threadId),
      );
      if (!release) throw new Error("A fork is already pending.");
      try {
        await api.orchestration.dispatchCommand({
          type: "thread.fork",
          commandId: newCommandId(),
          sourceThreadId: selection.threadId,
          sourceMessageId: messageId,
          targetThreadId,
          title: truncate(uiText("{title} (fork)", { title: source.title }, undefined, uiLocale)),
          createdAt: new Date().toISOString(),
        });
        // A slow response must not navigate a different pane/chat the owner opened
        // while this operation was in flight. The committed fork remains in Desk.
        const { thread: current, foreground } = currentForkOwner.current;
        if (
          forkOwnerMounted.current &&
          foreground &&
          current?.id === selection.threadId &&
          current.environmentId === selection.environmentId &&
          current.modelSelection.instanceId === selection.instanceId
        ) {
          await navigate({
            to: "/$environmentId/$threadId",
            params: {
              environmentId: selection.environmentId,
              threadId: targetThreadId,
            },
          });
        }
      } finally {
        release();
      }
    },
    [messageForkSelection, navigate, uiLocale],
  );
  useEffect(() => {
    setMessageForkSelection(null);
  }, [activeThread?.environmentId, activeThread?.id, activeThread?.modelSelection.instanceId]);

  // Empty state: no active thread
  useLayoutEffect(() => {
    if (!sharedChatRuntime) return;
    const element = paneElementRef.current;
    if (!element) return;
    const measure = () => setPaneWidth(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [sharedChatRuntime, activeThread?.id]);

  // Scheduling is a low-rate independent projection. Stable context keeps
  // token-by-token conversation renders out of its editor/list hot path.
  const scheduledThreadId =
    isServerThread &&
    threadRevertProvider !== "axiom" &&
    selectedProvider !== "axiom" &&
    activeProviderStatus?.driver !== "axiom" &&
    !!activeProviderStatus
      ? activeThread?.id
      : undefined;
  const scheduledModelSelection = activeThread?.modelSelection;
  const scheduledFollowupsContext = useMemo(
    () =>
      scheduledThreadId && scheduledModelSelection
        ? {
            environmentId,
            threadId: scheduledThreadId,
            modelSelection: scheduledModelSelection,
            // Scheduling targets the persisted choice even while a prior
            // provider still owns the running turn.
            provider:
              providerStatuses.find(
                (provider) => provider.instanceId === scheduledModelSelection.instanceId,
              ) ?? null,
            unavailable: activeEnvironmentUnavailable,
          }
        : undefined,
    [
      environmentId,
      scheduledThreadId,
      scheduledModelSelection,
      providerStatuses,
      activeEnvironmentUnavailable,
    ],
  );
  const providerTasksContext = useMemo(
    () =>
      scheduledThreadId && scheduledModelSelection
        ? {
            environmentId,
            threadId: scheduledThreadId,
            providerInstanceId: scheduledModelSelection.instanceId,
            activities: threadActivities,
            runtimeSession: subagentRuntimeSession,
            activeTurnId: activeLatestTurn?.turnId ?? null,
            activeTurnRunning: phase === "running",
            liveWork,
          }
        : undefined,
    [
      environmentId,
      scheduledThreadId,
      scheduledModelSelection,
      threadActivities,
      subagentRuntimeSession,
      activeLatestTurn?.turnId,
      phase,
      liveWork,
    ],
  );

  // Share the composer's current-turn stream check with the theme host. A
  // dangling assistant item from a prior turn must never animate this turn.
  const streamingReply = useMemo(
    () =>
      timelineMessages.some(
        (message) =>
          message.role === "assistant" &&
          message.streaming &&
          message.turnId === activeLatestTurn?.turnId,
      ),
    [timelineMessages, activeLatestTurn?.turnId],
  );

  const chatActivity = useMemo(
    () =>
      uiPresentation.deriveChatActivityPresentation({
        activities: threadActivities,
        runtimeSession: subagentRuntimeSession,
        liveWork,
        turnId: activeLatestTurn?.turnId ?? null,
        running: isWorking,
        preparing: false,
        connecting: isComposerConnecting,
        streaming: streamingReply,
        approvalCount: pendingApprovals.length,
        questionCount: pendingUserInputs.filter((question) => question.isBlocking).length,
      }),
    [
      threadActivities,
      subagentRuntimeSession,
      liveWork,
      activeLatestTurn?.turnId,
      isWorking,
      isComposerConnecting,
      streamingReply,
      pendingApprovals.length,
      pendingUserInputs,
      uiPresentation,
    ],
  );

  const requestedSignals = useVisualSignals();
  const { composer } = usePluginLayout();
  const composerAtTop = composer === "top" && !isMobile && !hasOnScreenKeyboard;
  // Only fold detailed activity if a currently enabled plugin uses it. Token
  // deltas leave the activity window and work log unchanged.
  const visualTurnId =
    phase === "running" &&
    activeLatestTurn?.state === "running" &&
    activeThread?.session?.activeTurnId === activeLatestTurn.turnId
      ? activeLatestTurn.turnId
      : null;
  const turnActivity = useMemo(
    () =>
      deriveTurnActivity({
        activities: threadActivities,
        workLogEntries,
        turnId: visualTurnId,
        runtimeId: subagentRuntimeId,
        running:
          requestedSignals.has("tool") ||
          requestedSignals.has("reasoning") ||
          requestedSignals.has("compacting") ||
          requestedSignals.has("resting") ||
          requestedSignals.has("responding"),
      }),
    [threadActivities, workLogEntries, visualTurnId, subagentRuntimeId, requestedSignals],
  );

  const compactionPulse = useCompactionPulse(
    threadActivities,
    routeThreadKey,
    requestedSignals.has("compacting") &&
      (visualTurnId !== null ||
        (!isWorking && !isComposerConnecting && activeThread?.session?.status === "ready"))
      ? visualTurnId
      : undefined,
    subagentRuntimeId,
  );

  const shouldRenderPlanSidebar = planSidebarOpen && hasPlanSidebarContent;
  // The former viewport breakpoint assumed one chat. Desk panes use their own
  // width; preserve the saved pin on narrow panes while the composer popovers
  // remain available, and restore the rail as soon as there is usable room.
  const canDockSessionRail = sharedChatRuntime
    ? (paneWidth ?? 0) >= 540
    : !shouldUsePlanSidebarSheet;
  const sessionRailVisible = sessionRailDocked && canDockSessionRail;
  // Requested policy follows the composer's exact account resolution: a valid
  // draft pick wins, otherwise the retained session precedes durable selection.
  // Materialized evidence is comparable only for that same account
  // and driver; an unsent account switch must not borrow another process's cap.
  const subagentPolicyEntries = sortProviderInstanceEntries(
    deriveProviderInstanceEntries(providerStatuses),
  );
  const subagentPolicyExplicitInstanceId =
    composerActiveProvider ??
    activeThread?.session?.providerInstanceId ??
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const subagentPolicyDriver =
    resolveProviderDriverKindForInstanceSelection(
      subagentPolicyEntries,
      providerStatuses,
      subagentPolicyExplicitInstanceId,
    ) ??
    (subagentPolicyExplicitInstanceId
      ? settings.providerInstances?.[subagentPolicyExplicitInstanceId]?.driver
      : undefined) ??
    ProviderDriverKind.make("codex");
  const subagentPolicyInstanceId = resolveComposerProviderInstance({
    entries: subagentPolicyEntries,
    configuredInstances: settings.providerInstances,
    activeProvider: composerActiveProvider,
    sessionInstanceId: activeThread?.session?.providerInstanceId,
    threadInstanceId: activeThread?.modelSelection.instanceId,
    defaultInstanceId: settings.defaultProviderInstanceId,
    projectInstanceId: activeProject?.defaultModelSelection?.instanceId,
    selectedProvider: subagentPolicyDriver,
    lockedProvider: null,
    lockedContinuationGroupKey: null,
  });
  const inheritedSubagentPolicy = inheritedInstanceSubagentPolicy(
    settings,
    subagentPolicyInstanceId,
    subagentPolicyDriver,
  );
  const sessionRailSubagentConcurrency = deriveSubagentConcurrencyPresentation({
    provider: subagentPolicyDriver,
    limits: composerSubagentLimits ?? activeThread?.subagentLimits,
    inheritedLimit: inheritedSubagentPolicy.limit,
    inheritedSource: inheritedSubagentPolicy.source,
    configuredLimit:
      activeThread?.session?.providerInstanceId === subagentPolicyInstanceId &&
      activeThread.session.provider === subagentPolicyDriver
        ? activeThread.session.maxConcurrentSubagents
        : undefined,
  });
  const sessionRailUsage = deriveLatestContextWindowSnapshot(threadActivities);
  const contextPolicyStatus = providerStatuses.find(
    (status) => status.instanceId === subagentPolicyInstanceId && status.driver === "codex",
  );
  const sessionRailProviderInstanceId = subagentPolicyInstanceId;
  const sessionRailProviderStatus =
    subagentPolicyEntries.find((entry) => entry.instanceId === sessionRailProviderInstanceId)
      ?.snapshot ??
    providerStatuses.find((status) => status.instanceId === sessionRailProviderInstanceId) ??
    null;
  const sessionRailQuotaDriver = selectedQuotaDriver({
    instanceId: sessionRailProviderInstanceId,
    configuredDriver: settings.providerInstances?.[sessionRailProviderInstanceId]?.driver,
    snapshot: sessionRailProviderStatus,
    session: activeThread?.session ?? null,
  });
  const { selectedModel: sessionRailSelectedModel, modelOptions: sessionRailModelOptions } =
    deriveEffectiveComposerModelState({
      draft: {
        activeProvider: composerActiveProvider,
        modelSelectionByProvider: composerQuotaModels ?? {},
      },
      providers: providerStatuses,
      selectedProvider: sessionRailQuotaDriver ?? subagentPolicyDriver,
      selectedInstanceId: sessionRailProviderInstanceId,
      threadModelSelection: activeThread?.modelSelection,
      projectModelSelection: activeProject?.defaultModelSelection,
      settings,
    });
  // Use the options the composer would actually dispatch. A fallback
  // catalogue may retain a saved effort that a fresh native list supersedes.
  // Codex has no prompt-injected effort, so the rail needs no text subscription.
  const railCodexOptions =
    subagentPolicyDriver === "codex"
      ? (() => {
          const input = {
            provider: subagentPolicyDriver,
            model: sessionRailSelectedModel,
            models:
              subagentPolicyEntries.find(
                (entry) => entry.instanceId === sessionRailProviderInstanceId,
              )?.models ?? [],
            modelOptions: sessionRailModelOptions?.[sessionRailProviderInstanceId],
          };
          return getComposerProviderState({
            ...input,
            models: getComposerTraitModels({
              ...input,
              source: sessionRailProviderStatus?.codexModelCatalogSource,
            }),
            prompt: "",
          }).modelOptionsForDispatch;
        })()
      : undefined;
  const sessionRailContextOverride =
    subagentPolicyDriver === "codex"
      ? deriveCodexContextWindowPresentation({
          requested:
            composerContextOverride !== undefined
              ? composerContextOverride
              : activeThread?.codexContextWindowOverride,
          inherited: inheritedCodexContextWindowOverride(
            settings,
            subagentPolicyInstanceId,
            subagentPolicyDriver,
          ),
          requestedAutoCompactTokenLimit: requestedCodexAutoCompactTokenLimit(
            settings,
            subagentPolicyInstanceId,
            subagentPolicyDriver,
          ),
          postTurn: codexPostTurnPreference(settings, subagentPolicyInstanceId, {
            model: sessionRailSelectedModel,
            options: railCodexOptions,
            chatPercent:
              composerPostTurnPercent !== undefined
                ? composerPostTurnPercent
                : activeThread?.codexPostTurnPercent,
            supported:
              contextPolicyStatus?.enabled === true &&
              contextPolicyStatus.runtimeCapabilities?.codexPostTurnCompaction === true,
          }),
          configured:
            activeThread?.session?.providerInstanceId === subagentPolicyInstanceId &&
            activeThread.session.provider === "codex"
              ? activeThread.session.codexContextWindowOverride
              : undefined,
          configuredAutoCompactTokenLimit:
            activeThread?.session?.providerInstanceId === subagentPolicyInstanceId &&
            activeThread.session.provider === "codex"
              ? activeThread.session.codexAutoCompactTokenLimit
              : undefined,
          canApplyWhenIdle:
            contextPolicyStatus?.enabled === true &&
            contextPolicyStatus.runtimeCapabilities?.codexContextWindow === true &&
            contextPolicyStatus.runtimeCapabilities.codexContextCompaction === true,
        })
      : null;
  const sessionRailRateLimits = shouldSurfaceProviderAccountRateLimits(sessionRailProviderStatus)
    ? (sessionRailProviderStatus?.accountRateLimits ?? null)
    : null;
  const quotaConnected =
    environmentId === primaryEnvironmentId
      ? quotaConnectionStatus.phase === "connected"
      : savedRuntime?.connectionState === "connected";
  const sessionRailQuotaContext: ProviderQuotaContext | undefined =
    activeThread && sessionRailQuotaDriver === "claudeAgent"
      ? {
          environmentId,
          selectedModel: sessionRailSelectedModel,
          ...claudeChatQuotaScope({
            instanceId: sessionRailProviderInstanceId,
            threadId: isServerThread ? activeThread.id : null,
            session: activeThread.session,
          }),
          scopeRevision: providerSkillsScopeRevision({
            cwd: gitCwd,
            instanceId: sessionRailProviderInstanceId,
            settings,
            snapshot: sessionRailProviderStatus,
          }),
          connected: quotaConnected,
        }
      : undefined;
  const isMobileRightDrawerOpen = mobileSessionSheetOpen || shouldRenderPlanSidebar;
  // Share the rail's visible-only subscription with this pane. The mobile
  // sheet may be in a portal, so ancestry alone cannot identify its chat.
  // Switching themes must never open, close or change a quota subscription.
  const railQuota = useProviderQuota(
    sessionRailQuotaContext,
    sessionRailVisible || (shouldUsePlanSidebarSheet && isMobileRightDrawerOpen),
  );
  const quotaWarning = useQuotaWarning({
    connected:
      !!activeThread &&
      requestedSignals.has("quotaWarning") &&
      quotaConnected &&
      (sessionRailQuotaDriver === "claudeAgent" || sessionRailProviderStatus?.enabled === true),
    sessionQuota: railQuota,
    rateLimits: sessionRailQuotaDriver === "claudeAgent" ? null : sessionRailRateLimits,
    selectedModel: sessionRailSelectedModel,
    antigravity: sessionRailQuotaDriver === "gemini",
  });
  const paneVisualState = visualState(requestedSignals, {
    focusMode: pane.focusMode === true,
    ...turnActivity,
    compacting: turnActivity.compacting || compactionPulse,
    connecting: isComposerConnecting,
    responding: visualTurnId !== null && streamingReply,
    // A queued follow-up and an unresolved receipt for a previous turn are
    // not live steering. Reuse only this pane's in-flight composer dispatches.
    steering:
      requestedSignals.has("steering") &&
      visualTurnId !== null &&
      steeringFollowUpViewItems.some((item) => {
        const pending = pendingSteerDispatchByMessageId[item.id];
        return (
          pending?.environmentId === environmentId &&
          pending.turnId === visualTurnId &&
          pending.providerInstanceId === (activeThread?.session?.providerInstanceId ?? null) &&
          pending.subagentRuntimeId === (subagentRuntimeId ?? null)
        );
      }),
    subagents: (chatActivity?.agentCount ?? 0) > 0,
    quotaWarning,
    approval: pendingApprovals.length > 0,
    question: pendingUserInputs.length > 0,
    turnState: activeLatestTurn?.state,
    settled: latestTurnSettled,
    busy: isWorking || codexRecovery !== null,
    backgroundWork: (chatActivity?.taskCount ?? 0) > 0,
    hasError:
      !!activeThread?.error ||
      activeThread?.session?.status === "error" ||
      (activeLatestTurn?.state === "interrupted" && !!activeThread?.session?.lastError),
  });
  const shouldRenderRightColumn =
    (shouldRenderPlanSidebar && !shouldUsePlanSidebarSheet) || sessionRailVisible;
  const sidebarContext = useOptionalSidebar();
  const sidebarOpenMobile = sidebarContext?.isMobile ? sidebarContext.openMobile : false;
  const rightDrawerSwipeHandlers = useHorizontalCanvasSwipe({
    enabled:
      !!activeThread &&
      shouldUsePlanSidebarSheet &&
      (isMobile || hasOnScreenKeyboard) &&
      !sidebarOpenMobile &&
      !isMobileRightDrawerOpen &&
      selectedSubagent === null &&
      expandedImage === null,
    onSwipeLeft: () => {
      triggerHaptic("tick");
      setMobileSessionSheetOpen(true);
    },
  });

  const headerSwipeRef = useRef<{ startX: number; startY: number } | null>(null);
  const suppressHeaderClickRef = useRef(false);
  const headerEnvironmentId = activeThread?.environmentId;
  const headerProjectId = activeThread?.projectId;
  const cycleHeaderConversation = useCallback(
    (direction: "previous" | "next") => {
      if (!activeThreadId || !headerEnvironmentId) return;
      const currentTabKey =
        props.routeKind === "draft" && props.draftId
          ? deskTabKey({ kind: "draft", draftId: props.draftId })
          : deskTabKey({ kind: "server", threadRef: routeThreadRef });
      const desk = useDeskStore.getState().desk;
      const group = deskGroupForView(desk, currentTabKey);
      if (group && group.tabs.length > 1) {
        const currentIndex = group.tabs.indexOf(
          group.sidebarView && group.activeTabKey ? group.activeTabKey : currentTabKey,
        );
        if (currentIndex !== -1) {
          const delta = direction === "next" ? 1 : -1;
          const nextTabKey =
            group.tabs[(currentIndex + delta + group.tabs.length) % group.tabs.length];
          const nextTarget = nextTabKey ? desk.targets[nextTabKey] : undefined;
          if (nextTarget) {
            triggerHaptic("tick");
            useDeskStore.getState().dispatch({
              type: "open",
              target: nextTarget,
              preview: false,
              groupId: group.id,
            });
            if (nextTarget.kind === "server") {
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(nextTarget.threadRef),
              });
            } else {
              void navigate({
                to: "/draft/$draftId",
                params: buildDraftThreadRouteParams(nextTarget.draftId),
              });
            }
            return;
          }
        }
      }

      if (props.routeKind !== "server") return;
      const scopedThreads = selectThreadsForEnvironment(
        useStore.getState(),
        headerEnvironmentId,
      ).filter(
        (candidate) =>
          candidate.archivedAt == null &&
          (headerProjectId !== null
            ? candidate.projectId === headerProjectId
            : candidate.projectId === null),
      );
      const sortedThreads = sortThreads(scopedThreads, "updated_at");
      if (sortedThreads.length <= 1) return;
      const currentIndex = sortedThreads.findIndex((candidate) => candidate.id === activeThreadId);
      if (currentIndex === -1) return;
      const delta = direction === "next" ? 1 : -1;
      const nextThread =
        sortedThreads[(currentIndex + delta + sortedThreads.length) % sortedThreads.length];
      if (!nextThread || nextThread.id === activeThreadId) return;
      triggerHaptic("tick");
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(headerEnvironmentId, nextThread.id)),
      });
    },
    [
      headerEnvironmentId,
      activeThreadId,
      headerProjectId,
      navigate,
      props.draftId,
      props.routeKind,
      routeThreadRef,
    ],
  );

  const handleHeaderTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      suppressHeaderClickRef.current = false;
      if (pane.focusMode || !isMobile || event.touches.length !== 1) {
        headerSwipeRef.current = null;
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      headerSwipeRef.current = { startX: touch.clientX, startY: touch.clientY };
    },
    [isMobile, pane.focusMode],
  );

  const handleHeaderTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLElement>) => {
      const swipe = headerSwipeRef.current;
      headerSwipeRef.current = null;
      if (pane.focusMode || !swipe || !isMobile) return;
      const touch = event.changedTouches.item(0);
      if (!touch) return;
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      if (dy >= 36 && dy > absX * 1.3) {
        suppressHeaderClickRef.current = true;
        triggerHaptic("tick");
        useCommandPaletteStore.getState().setOpen(true);
        return;
      }
      if (absX >= 48 && absX > absY * 1.3) {
        suppressHeaderClickRef.current = true;
        cycleHeaderConversation(dx < 0 ? "next" : "previous");
      }
    },
    [cycleHeaderConversation, isMobile, pane.focusMode],
  );

  const handleHeaderTouchCancel = useCallback(() => {
    headerSwipeRef.current = null;
  }, []);

  if (!activeThread) {
    return <NoActiveThreadState />;
  }

  const headerControls = (
    <ChatHeader
      compact={Boolean(props.navigationSlot) && !props.navigationShowsTitle}
      activeThreadEnvironmentId={activeThread.environmentId}
      activeThreadTitle={activeThread.title}
      activeProjectName={activeProject?.name}
      openInCwd={gitCwd}
      keybindings={keybindings}
      availableEditors={availableEditors}
      terminal={terminal}
    />
  );

  const scrollControlMode = resolveTimelineScrollControlMode({
    showScrollToBottom,
    currentMessageTopOffscreenAbove: isCurrentMessageTopOffscreenAbove,
    hasMessages: timelineEntries.length > 0,
  });

  const paneContent = (
    <div
      ref={paneElementRef}
      data-visual-running={phase === "running"}
      data-visual-state={paneVisualState}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
    >
      {/* Top bar — hidden while the mobile composer has the on-screen keyboard
          open (data attribute set by ChatComposer) to maximize vertical room.
          The header itself must own :has(). As a group on the root, any label
          changing in the chat restyled every element of the whole transcript. */}
      <header
        data-chat-view-header="true"
        data-cafe-swipe-ignore={isMobile ? "true" : undefined}
        data-mac-titlebar={!props.navigationSlot && isMacDesktopTitlebar}
        className={cn(
          "has-[~*_[data-chat-composer-keyboard-open=true]]:hidden",
          props.navigationSlot
            ? "shrink-0"
            : isElectron
              ? "border-b border-border drag-region flex h-[52px] items-center px-3 sm:px-5 wco:h-[env(titlebar-area-height)] wco:pr-[calc(100vw-env(titlebar-area-width)-env(titlebar-area-x)+1em)]"
              : "border-b border-border py-0.5 pl-[calc(env(safe-area-inset-left)+0.75rem)] pr-[calc(env(safe-area-inset-right)+0.75rem)] sm:pl-[calc(env(safe-area-inset-left)+1.25rem)] sm:pr-[calc(env(safe-area-inset-right)+1.25rem)] md:py-3",
        )}
        onTouchStart={handleHeaderTouchStart}
        onTouchEnd={handleHeaderTouchEnd}
        onTouchCancel={handleHeaderTouchCancel}
        onClickCapture={(event) => {
          if (suppressHeaderClickRef.current) {
            suppressHeaderClickRef.current = false;
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <VisualLayers target="titleBar" />
        {props.navigationSlot ? (
          props.navigationSlot(headerControls)
        ) : pane.focusMode !== undefined && routeKind === "server" ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {headerControls}
            <DeskFocusButton threadRef={routeThreadRef} />
          </div>
        ) : (
          headerControls
        )}
      </header>
      {pane.active &&
      pane.visible &&
      messageForkSelection &&
      messageForkSelection.environmentId === activeThread.environmentId &&
      messageForkSelection.threadId === activeThread.id &&
      messageForkSelection.instanceId === activeThread.modelSelection.instanceId ? (
        <MessageForkDialog
          key={`${activeThread.environmentId}:${activeThread.id}:${activeThread.modelSelection.instanceId}:${messageForkSelection.messageId}`}
          messageId={messageForkSelection.messageId}
          accountLabel={activeProviderStatus?.displayName ?? "this Claude account"}
          busy={isForkingMessage}
          disabled={!messageForkAvailable}
          onClose={() =>
            setMessageForkSelection((current) =>
              current === messageForkSelection ? null : current,
            )
          }
          onFork={onForkSelectedMessage}
        />
      ) : null}

      {/* Error banner */}
      <ThreadErrorBanner
        error={activeThread.error}
        errorOrigin={activeThread.errorOrigin}
        scopeKey={`${activeThread.environmentId}\u0000${activeThread.id}`}
        environmentId={activeThread.environmentId}
        threadId={activeThread.id}
        canContinueInNewChat={
          isServerThread &&
          pane.active &&
          pane.visible &&
          !activeEnvironmentUnavailable &&
          !isWorking &&
          latestTurnSettled
        }
        onContinueInNewChat={onContinueInNewChat}
        canPrepareShorterResponse={canPrepareShorterResponse}
        onPrepareShorterResponse={
          claudeResponseLimitFailure && selectedProvider === "claudeAgent"
            ? prepareShorterResponse
            : undefined
        }
      />
      {/* Main content area with optional plan / session rail */}
      <ChatFileArea
        environmentId={activeThread.environmentId}
        threadId={activeThread.id}
        fullAccess={isServerThread && serverThread.runtimeMode === "full-access"}
        visible={pane.visible}
        preview={settings.previewChatFiles}
        pane={{
          active: pane.active,
          focusComposer,
          toggleSidebar: sidebarContext?.toggleSidebar,
          facts: {
            provider: sessionRailProviderStatus?.displayName ?? subagentPolicyDriver,
            model: sessionRailSelectedModel,
            status: chatActivity?.label ?? null,
          },
        }}
      >
        {/* Chat column */}
        <ChatFileDropZone
          visible={pane.visible}
          threadKey={routeThreadKey}
          onFiles={(files) => {
            // Use the owning pane, even when a sibling has keyboard focus.
            readComposerHandle(composerRef)?.attachFiles(files);
            focusComposer();
          }}
          {...(shouldUsePlanSidebarSheet && (isMobile || hasOnScreenKeyboard)
            ? rightDrawerSwipeHandlers
            : {})}
        >
          {/* Provider health must not resize the independently docked Tasks panel. */}
          <ProviderStatusBanner status={activeProviderStatus} />
          <PluginViews placement="chat" running={phase === "running"} />
          {/* Move the wrapper without remounting either the list or editor. */}
          <div
            data-chat-messages=""
            className={cn("relative flex min-h-0 flex-1 flex-col", composerAtTop && "order-last")}
          >
            {/* Messages — LegendList handles virtualization and scrolling internally */}
            <MessagesTimeline
              visualizationPane={visualizationPane}
              visualizationRuntimeMode={isServerThread ? serverThread.runtimeMode : null}
              onVisualizationHistoryViewport={visualizations.observeViewport}
              key={activeThread.id}
              {...(pane.visible && scheduledFollowupsContext
                ? { scheduledFollowups: scheduledFollowupsContext }
                : {})}
              isThreadHistoryHydrating={isServerThread && !serverThreadDetailHydrated}
              isWorking={isWorking}
              showWorkingIndicator={!chatActivity}
              activeTurnInProgress={isWorking || !latestTurnSettled}
              activeTurnId={activeLatestTurn?.turnId ?? null}
              activeTurnStartedAt={activeWorkStartedAt}
              listRef={legendListRef}
              timelineEntries={timelineEntries}
              streamingMessage={reflowAcp ? null : liveMessage}
              historicalWorkLogSummariesByTurnId={historicalWorkLogSummariesByTurnId}
              historyRevision={activeLatestTurn?.turnId ?? ""}
              completionDividerAfterEntryId={completionDividerAfterEntryId}
              completionSummary={completionSummary}
              activeThreadId={activeThread.id}
              activeThreadEnvironmentId={activeThread.environmentId}
              revertTurnCountByUserMessageId={revertTurnCountByUserMessageId}
              onRevertUserMessage={onRevertUserMessage}
              failedUserMessageIds={failedUserMessageIds}
              {...failedMessageActions}
              failedMessageEditDisabled={!composerDraftEmpty}
              resentMessageIds={resentMessageIds}
              awaitingDeliveryMessageIds={awaitingDeliveryMessageIds}
              steerReceipts={steerReceipts}
              automaticRecoveryTurnId={
                codexRecovery !== null ? (activeLatestTurn?.turnId ?? null) : null
              }
              resendingMessageId={
                resendInFlightRef.current?.threadKey === routeThreadKey ? resendingMessageId : null
              }
              messageResendDisabled={
                isSendBusy ||
                isComposerConnecting ||
                activeEnvironmentUnavailable ||
                isRevertingCheckpoint ||
                activePendingApproval !== null ||
                activePendingUserInput !== null ||
                resendingMessageId !== null
              }
              onForkMessage={
                isServerThread && activeThread.session?.provider === "claudeAgent"
                  ? onSelectForkMessage
                  : undefined
              }
              messageForkDisabled={!messageForkAvailable}
              isRevertingCheckpoint={isRevertingCheckpoint}
              onImageExpand={onExpandTimelineImage}
              activeProvider={activeThread.session?.provider ?? null}
              subagentRuntimeSession={subagentRuntimeSession}
              markdownCwd={gitCwd ?? undefined}
              additionalWorkspaceRoots={
                activeProject?.additionalWorkspaceRoots ?? EMPTY_ADDITIONAL_WORKSPACE_ROOTS
              }
              timestampFormat={timestampFormat}
              workspaceRoot={activeWorkspaceRoot}
              skills={activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS}
              stickToEndRevision={stickTimelineToEndRevision}
              autoFollowTail={timelineAutoFollowTail}
              fadeBottomEdge={isTimelineScrolledAway}
              scrollControl={
                scrollControlMode !== null ? (
                  <ScrollToBottomControl
                    mode={scrollControlMode}
                    onScrollToBottom={() => scrollToEnd(true)}
                    onScrollToCurrentMessageTop={() => scrollToCurrentMessageTop(true)}
                  />
                ) : undefined
              }
              initialViewPosition={initialTimelinePosition}
              viewPositionCache={timelineViews}
              viewPositionKey={routeThreadKey}
              cancelStickToEndRef={cancelTimelineStickToEndRef}
              onIsAtEndChange={onIsAtEndChange}
              onCurrentMessageOffscreenBelowChange={onCurrentMessageOffscreenBelowChange}
              onCurrentMessageTopOffscreenAboveChange={onCurrentMessageTopOffscreenAboveChange}
              onUserScrollIntent={onTimelineUserScrollIntent}
              selectedSubagent={selectedSubagent}
              onOpenSubagentDetail={openSubagentDetail}
              onCloseSubagentDetail={closeSubagentDetail}
              onProviderDiagnosticAction={onProviderDiagnosticAction}
              {...(desktopDebugEnabled
                ? { onDebugScrollEvent: recordTimelineScrollDebugEvent }
                : {})}
            />
          </div>

          {/* Mobile browsers can already exclude the system nav bar from the
              viewport while reporting safe-area-inset-bottom. Adding that inset
              here would leave phantom space beneath the composer. */}
          <div
            data-composer-dock={composerAtTop ? "top" : "bottom"}
            className="pb-2 pt-1 pl-[calc(env(safe-area-inset-left)+0.75rem)] pr-[calc(env(safe-area-inset-right)+0.75rem)] sm:pl-[calc(env(safe-area-inset-left)+1.25rem)] sm:pr-[calc(env(safe-area-inset-right)+1.25rem)] md:pb-4 md:pt-2"
          >
            <PluginViews placement="composer" running={phase === "running"} />
            {codexRecovery && !sessionRailVisible ? (
              <div className="mx-auto mb-2 max-w-208">
                <CodexRecoveryNotice
                  presentation={codexRecovery}
                  onStop={() => void onInterrupt()}
                  disabled={activeEnvironmentUnavailable || stopInFlight}
                />
              </div>
            ) : null}
            {isServerThread && activeThread.session?.provider === "codex" && (
              <ComposerAsyncQuestionsPanel
                environmentId={activeThread.environmentId}
                threadId={activeThread.id}
                activities={activeThread.activities}
                deliveryDisabled={
                  isSendBusy || isComposerConnecting || activeEnvironmentUnavailable
                }
                onAnswer={enqueueAsyncQuestionAnswer}
                onResolve={resolveAsyncQuestions}
              />
            )}
            <div className="relative isolate">
              <ComposerBannerStack className="relative z-0" items={composerBannerItems} />
              <div className="relative z-10">
                <ChatComposer
                  activity={chatActivity}
                  activityStartedAt={
                    // Background children and failed-root recovery are not a
                    // running root interval. Preserve exact turn/dispatch timing
                    // through command changes, without making elapsed time an
                    // input to liveness or provider control admission.
                    phase === "running" || isSendBusy ? activeWorkStartedAt : null
                  }
                  onFocusSessionRail={() => sessionRailFocusRef.current?.focus()}
                  composerRef={composerRef}
                  composerDraftTarget={composerDraftTarget}
                  environmentId={environmentId}
                  routeKind={routeKind}
                  routeThreadRef={routeThreadRef}
                  draftId={draftId}
                  activeThreadId={activeThreadId}
                  activeThreadEnvironmentId={activeThread?.environmentId}
                  activeThread={activeThread}
                  isServerThread={isServerThread}
                  isLocalDraftThread={isLocalDraftThread}
                  phase={phase}
                  recoveryStopAvailable={hasRecoveryStop}
                  backgroundStopAvailable={hasBackgroundStop}
                  connectingStopAvailable={hasConnectingStop}
                  stopInFlight={stopInFlight}
                  isConnecting={isComposerConnecting}
                  isSendBusy={isSendBusy}
                  environmentUnavailable={activeEnvironmentUnavailableState}
                  activePendingApproval={activePendingApproval}
                  pendingApprovals={pendingApprovals}
                  pendingUserInputs={pendingUserInputs}
                  activePendingProgress={activePendingProgress}
                  activePendingResolvedAnswers={activePendingResolvedAnswers}
                  activePendingIsResponding={activePendingIsResponding}
                  activePendingAutoResolutionSnoozed={activePendingAutoResolutionSnoozed}
                  activePendingDraftAnswers={activePendingDraftAnswers}
                  activePendingQuestionIndex={activePendingQuestionIndex}
                  respondingRequestIds={respondingRequestIds}
                  activePlan={composerActivePlan}
                  activeSubagents={activeSubagentEntries}
                  scheduledFollowups={scheduledFollowupsContext}
                  providerTasks={providerTasksContext}
                  onOpenSubagentDetail={openSubagentDetail}
                  sidebarProposedPlan={visibleSidebarProposedPlan}
                  planSidebarOpen={shouldRenderPlanSidebar}
                  sessionRailVisible={sessionRailVisible}
                  {...(canDockSessionRail ? { onShowSessionRail: showSessionRail } : {})}
                  goalControlsSupported={goalControlsSupported}
                  lockedProvider={null}
                  providerStatuses={providerStatuses as ServerProvider[]}
                  activeProjectDefaultModelSelection={activeProject?.defaultModelSelection}
                  activeThreadModelSelection={activeThread?.modelSelection}
                  activeThreadActivities={activeThread?.activities}
                  settings={settings}
                  keybindings={keybindings}
                  gitCwd={gitCwd}
                  skillsProjectId={gitCwd === activeProject?.cwd ? activeProject.id : null}
                  followUpQueueItems={followUpQueueViewItems}
                  steeringFollowUpItems={steeringFollowUpViewItems}
                  followUpQueuePaused={serverFollowUpQueuePaused}
                  followUpQueueActionLabel={followUpQueueActionLabel}
                  followUpQueueActionTitle={followUpQueueActionTitle}
                  promptRef={promptRef}
                  composerImagesRef={composerImagesRef}
                  shouldAutoScrollRef={isAtEndRef}
                  scheduleStickToBottom={scrollToEnd}
                  onSend={onSend}
                  onSteer={onSteer}
                  onToggleFollowUpQueueItem={onToggleFollowUpQueueItem}
                  onActivateFollowUpQueueItem={onActivateFollowUpQueueItem}
                  onRemoveFollowUpQueueItem={onRemoveFollowUpQueueItem}
                  onEditFollowUpQueueItem={onEditFollowUpQueueItem}
                  queueEditing={Boolean(queueEditingItemId)}
                  onSaveQueueEdit={onSaveQueueEdit}
                  onCancelQueueEdit={() => finishQueueEditing(false)}
                  onResumeFollowUpQueue={isServerFollowUpQueue ? onResumeFollowUpQueue : undefined}
                  onClearFollowUpQueue={onClearFollowUpQueue}
                  onInterrupt={onInterrupt}
                  onRespondToApproval={onRespondToApproval}
                  onSelectActivePendingUserInputOption={onSelectActivePendingUserInputOption}
                  onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
                  onSkipActivePendingUserInputQuestion={onSkipActivePendingUserInputQuestion}
                  onDismissActivePendingUserInput={onDismissActivePendingUserInput}
                  onRespondToInteraction={onRespondToInteraction}
                  onResolveInteractionUrl={onResolveInteractionUrl}
                  onPreviousActivePendingUserInputQuestion={
                    onPreviousActivePendingUserInputQuestion
                  }
                  onChangeActivePendingUserInputCustomAnswer={
                    onChangeActivePendingUserInputCustomAnswer
                  }
                  onSnoozeActivePendingUserInput={onSnoozeActivePendingUserInput}
                  onProviderModelSelect={onProviderModelSelect}
                  togglePlanSidebar={togglePlanSidebar}
                  onOpenGoalDialog={openThreadGoalDialog}
                  focusComposer={focusComposer}
                  scheduleComposerFocus={scheduleComposerFocus}
                  setThreadError={setThreadError}
                  onExpandImage={onExpandTimelineImage}
                />
              </div>
            </div>
          </div>
        </ChatFileDropZone>

        {shouldRenderRightColumn ? (
          <ResizableRightPanel
            defaultWidth={
              sharedChatRuntime ? Math.min(340, Math.max(220, (paneWidth ?? 660) / 3)) : undefined
            }
            ref={sessionRailFocusRef}
          >
            {shouldRenderPlanSidebar ? (
              <PlanSidebar
                activeProposedPlan={visibleSidebarProposedPlan}
                label={planSidebarLabel}
                environmentId={environmentId}
                markdownCwd={gitCwd ?? undefined}
                workspaceRoot={activeWorkspaceRoot}
                mode="sidebar"
                framed={false}
                className={
                  sessionRailVisible ? "min-h-0 flex-1 border-b border-border/60" : "min-h-0 flex-1"
                }
                onClose={closePlanSidebar}
              />
            ) : null}
            {sessionRailVisible ? (
              <SessionRail
                docked
                isTurnRunning={phase === "running"}
                visualState={paneVisualState}
                codexRecovery={codexRecovery}
                onStopCodexRecovery={() => void onInterrupt()}
                codexRecoveryStopDisabled={activeEnvironmentUnavailable || stopInFlight}
                scheduledFollowups={scheduledFollowupsContext}
                providerTasks={providerTasksContext}
                plan={composerActivePlan}
                subagents={activeSubagentEntries}
                onOpenSubagentDetail={openSubagentDetail}
                usage={sessionRailUsage}
                rateLimits={sessionRailRateLimits}
                quotaStatus={accountQuotaStatus(sessionRailProviderStatus)}
                quotaContext={sessionRailQuotaContext}
                sessionQuota={railQuota}
                geminiQuotaTarget={
                  quotaConnected
                    ? geminiQuotaTarget(environmentId, sessionRailProviderStatus)
                    : undefined
                }
                subagentConcurrency={sessionRailSubagentConcurrency}
                codexContextWindow={sessionRailContextOverride}
                usageResetAction={
                  <ProviderUsageResetButton
                    key={`${environmentId}:${sessionRailProviderStatus?.instanceId ?? ""}`}
                    provider={sessionRailProviderStatus}
                    request={(input) =>
                      requireEnvironmentConnection(environmentId).client.server.usageReset(input)
                    }
                  />
                }
                onShowInComposer={hideSessionRail}
                className="min-h-0 flex-1"
              />
            ) : null}
          </ResizableRightPanel>
        ) : null}
      </ChatFileArea>
      {/* end horizontal flex container */}

      {shouldUsePlanSidebarSheet ? (
        <RightPanelSheet
          open={isMobileRightDrawerOpen}
          onClose={() => {
            setMobileSessionSheetOpen(false);
            if (planSidebarOpen) closePlanSidebar();
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col pt-safe pr-safe">
            {hasPlanSidebarContent ? (
              <PlanSidebar
                activeProposedPlan={visibleSidebarProposedPlan}
                label={planSidebarLabel}
                environmentId={environmentId}
                markdownCwd={gitCwd ?? undefined}
                workspaceRoot={activeWorkspaceRoot}
                mode="sheet"
                framed={false}
                className="max-h-[52%] min-h-0 shrink-0 border-b border-border/60"
                onClose={() => {
                  setMobileSessionSheetOpen(false);
                  if (planSidebarOpen) closePlanSidebar();
                }}
              />
            ) : null}
            <SessionRail
              active={isMobileRightDrawerOpen}
              isTurnRunning={phase === "running"}
              visualState={paneVisualState}
              codexRecovery={codexRecovery}
              onStopCodexRecovery={() => void onInterrupt()}
              codexRecoveryStopDisabled={activeEnvironmentUnavailable || stopInFlight}
              scheduledFollowups={scheduledFollowupsContext}
              providerTasks={providerTasksContext}
              plan={composerActivePlan}
              subagents={activeSubagentEntries}
              onOpenSubagentDetail={openSubagentDetail}
              usage={sessionRailUsage}
              rateLimits={sessionRailRateLimits}
              quotaStatus={accountQuotaStatus(sessionRailProviderStatus)}
              quotaContext={sessionRailQuotaContext}
              sessionQuota={railQuota}
              geminiQuotaTarget={
                quotaConnected
                  ? geminiQuotaTarget(environmentId, sessionRailProviderStatus)
                  : undefined
              }
              subagentConcurrency={sessionRailSubagentConcurrency}
              codexContextWindow={sessionRailContextOverride}
              usageResetAction={
                <ProviderUsageResetButton
                  key={`${environmentId}:${sessionRailProviderStatus?.instanceId ?? ""}`}
                  provider={sessionRailProviderStatus}
                  request={(input) =>
                    requireEnvironmentConnection(environmentId).client.server.usageReset(input)
                  }
                />
              }
              onShowInComposer={() => {
                setMobileSessionSheetOpen(false);
                if (planSidebarOpen) closePlanSidebar();
              }}
              className="min-h-0 flex-1"
            />
          </div>
        </RightPanelSheet>
      ) : null}

      {expandedImage && (
        <ExpandedImageDialog preview={expandedImage} onClose={closeExpandedImage} />
      )}
      {activeThread && goalControlsSupported ? (
        <ThreadGoalDialog
          open={threadGoalDialog.open}
          requestRevision={threadGoalDialog.revision}
          mode={threadGoalDialog.mode}
          seedObjective={threadGoalDialog.seedObjective}
          confirmReplacement={threadGoalDialog.confirmReplacement}
          goal={activeThread.goal ?? null}
          activeTurnStartedAt={activeThread.latestTurn?.startedAt ?? null}
          isTurnRunning={phase === "running"}
          onOpenChange={(open) => {
            if (!open) {
              closeThreadGoalDialog();
            }
          }}
          onSetGoal={setThreadGoal}
          onClearGoal={clearThreadGoal}
        />
      ) : null}
    </div>
  );
  return <ChatReferenceContext value={chatReferences}>{paneContent}</ChatReferenceContext>;
}

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  canExpandQueuedFollowUpText,
  deriveActiveSubagentWorkEntries,
  deriveChatActivityPresentation,
  deriveHistoricalWorkLogSummaries,
  deriveSubagentWorkEntries,
  deriveTurnCompletionSummary,
  deriveWorkLogEntries,
  describeSendFailureMessage,
  getUsageStatsDetailDiagnostics,
  previewQueuedFollowUpText,
  queuedFollowUpActionLabel,
  queuedFollowUpActionTitle,
  resolveServerConfigVersionMismatch,
};
