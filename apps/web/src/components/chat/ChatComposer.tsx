import { saveAcknowledgedPolicyOverlay } from "../../lib/acknowledgedPolicyOverlay";
import { useUiLocale, useUiPresentation } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { providerSkillsScopeRevision, useProviderSkills } from "./useProviderSkills";
import { ChatInlineText } from "./ChatInlineText";
import { useProviderCommands } from "./useProviderCommands";
import type { ProviderQuotaContext } from "./useProviderQuota";
import { geminiQuotaTarget, type GeminiQuotaTarget } from "./useGeminiQuotaRefresh";
import { claudeChatQuotaScope, selectedQuotaDriver } from "../../lib/claudeSessionQuota";
import { useWsConnectionStatus } from "../../rpc/wsConnectionState";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import type { ScheduledFollowupsContext } from "./ScheduledFollowups";
import type { ProviderTasksContext } from "./ProviderTasks";
import type {
  AxiomCommand,
  ApprovalRequestId,
  ChatFileAttachment,
  DictationTranscriptionModel,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderSkillsInput,
  ProviderCommandsInput,
  ProviderApprovalDecision,
  ProviderDeliveryPriority,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  ServerProvider,
  SubagentLimits,
  ThreadId,
} from "@cafecode/contracts";
import {
  CHAT_IMAGE_MAX_BYTES,
  isPluginProviderAccount,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@cafecode/contracts";
import { createModelSelection, normalizeModelSlug } from "@cafecode/shared/model";
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { flushSync } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import {
  clampCollapsedComposerCursor,
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  replaceTextRange,
} from "../../composer-logic";
import { deriveComposerSendState, readFileAsDataUrl } from "../ChatView.logic";
import {
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  type DraftId,
  type PersistedComposerImageAttachment,
  useComposerDraftStore,
  flushComposerDraftPersistence,
  useComposerThreadDraft,
  useEffectiveComposerModelState,
} from "../../composerDraftStore";
import {
  shouldUseCompactComposerPrimaryActions,
  shouldUseCompactComposerFooter,
} from "../composerFooterLayout";
import { type ComposerPromptEditorHandle, ComposerPromptEditor } from "../ComposerPromptEditor";
import {
  type CafeSecretSendIssue,
  readThreadSecretsApi,
} from "../../cafeSecrets/cafeSecretsClient";
import {
  type ReportedCafeSecretIssue,
  useCafeSecretsComposerState,
} from "../../cafeSecrets/useCafeSecretsComposerState";
import { cafeSecretIssueMessage } from "../../cafeSecrets/feedback";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { type ComposerCommandItem, ComposerCommandMenu } from "./ComposerCommandMenu";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ClaudeDeliveryPriorityPicker } from "./ClaudeDeliveryPriorityPicker";
import { hasBoundAstreaDraft, hasComposerPayload, useAstreaDraft } from "../../astreaDrafts";
import { astreaContentScope } from "../../astreaPrivacy";
import { AstreaMigrationReview } from "./AstreaMigrationReview";
import { AxiomSecurityControl } from "./AxiomSecurityControl";
import { AxiomMcpControl } from "./AxiomMcpControl";
import { AxiomWebSearchControl } from "./AxiomWebSearchControl";
import { ComposerTab } from "./ComposerTab";
import { useUiStateStore } from "../../uiStateStore";
import { ComposerConnectors } from "./ComposerConnectors";
import { ComposerAttachImageButton } from "./ComposerAttachImageButton";
import { FileAttachmentPendingPill, FileAttachmentPill } from "./FileAttachmentPill";
import { uploadFileAttachment } from "../../attachments/fileAttachments";
import { isComposerImageFile, type ComposerFileAttachment } from "../../attachments/composerFiles";
import {
  isOptimizableComposerImageFile,
  optimizeComposerImageFile,
} from "../../attachments/imageOptimization";
import {
  formatAttachmentSizeLimitLabel,
  combinedAttachmentLimitMessage,
  getImageOptimizeTargetBytes,
  getProviderAttachmentPolicy,
  needsImageStreaming,
} from "../../attachments/providerImagePolicy";
import { ComposerDictationButton } from "./ComposerDictationButton";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { ComposerPendingApprovalPanel } from "./ComposerPendingApprovalPanel";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import type { ComposerInteractionCallbacks } from "./ComposerInteractionCard";
import { ComposerTaskProgress } from "./ComposerTaskProgress";
import { resolveComposerMenuActiveItemId } from "./composerMenuHighlight";
import { searchSlashCommandItems } from "./composerSlashCommandSearch";
import {
  getComposerProviderState,
  getComposerTraitModels,
  getModelOptionsForModelChange,
  renderProviderTraitsMenuContent,
} from "./composerProviderState";
import { useComposerTraitControls } from "./TraitsPicker";
import { celestialCatalog } from "./celestialPicker.logic";
import { claudePaperSunCatalog } from "./claudePaperSun.logic";
import { geminiCelestialCatalog } from "./geminiCelestial.logic";
import { grokEventHorizonCatalog } from "./grokEventHorizon.logic";
import { ContextWindowMeter } from "./ContextWindowMeter";
import { ContextWindowDetails } from "./ContextWindowDetails";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { SubagentConcurrencyControl } from "./SubagentConcurrencyControl";
import { CodexContextWindowControl } from "./CodexContextWindowControl";
import { useCodexModelRefresh } from "./useCodexModelRefresh";
import { useCodexContextWindowOverride } from "./useCodexContextWindowOverride";
import {
  buildCodexContextWindowEditorKey,
  codexPostTurnPreference,
  deriveCodexContextWindowPresentation,
  inheritedCodexContextWindowOverride,
  requestedCodexAutoCompactTokenLimit,
  type CodexContextWindowPresentation,
} from "../../codexContextWindow";
import {
  inheritedInstanceSubagentPolicy,
  deriveSubagentConcurrencyPresentation,
  subagentLimitKey,
  subagentLimitsEqual,
  withSubagentLimit,
  type SubagentConcurrencyPresentation,
} from "../../subagentConcurrency";
import { CornerSparkles, VisualLayers } from "../../renderPlugins/useRenderSlot";
import { ComposerActivityStatus } from "./ComposerActivityStatus";
import { ComputerUseControl, useComputerUseSession } from "./ComputerUseControl";
import type { ChatActivityPresentation } from "./chatActivity";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { useRelayImageResource } from "../../environments/relay/media";
import { cn, newCommandId, randomUUID } from "~/lib/utils";
import { MenuItem } from "../ui/menu";
import { resolveShortcutCommand } from "../../keybindings";
import { Button } from "../ui/button";
import { SwipeableRow, type SwipeRowActionConfig } from "../ui/SwipeableRow";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { Spinner } from "../ui/spinner";
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CirclePauseIcon,
  ClockIcon,
  CornerDownLeftIcon,
  ImageIcon,
  PencilIcon,
  RotateCcwIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  deriveProviderInstanceEntries,
  resolveProviderDriverKindForInstanceSelection,
  resolveComposerProviderInstance,
  sortProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import type { UnifiedSettings } from "@cafecode/contracts/settings";
import type { SessionPhase, Thread } from "../../types";
import type { PendingUserInputDraftAnswer } from "../../pendingUserInput";
import type {
  ActivePlanState,
  LatestProposedPlanState,
  PendingApproval,
  PendingUserInput,
  WorkLogEntry,
} from "../../session-logic";
import { deriveLatestContextWindowSnapshot } from "../../lib/contextWindow";
import { deriveGenerationRate } from "../../lib/generationRate";
import {
  accountQuotaStatus,
  type AccountQuotaStatus,
  shouldSurfaceProviderAccountRateLimits,
} from "../../lib/codexRateLimits";
import { formatProviderSkillDisplayName } from "../../providerSkillPresentation";
import { searchProviderSkills } from "../../providerSkillSearch";
import { useHasOnScreenKeyboard } from "../../hooks/useMediaQuery";
import { triggerHaptic } from "../../lib/haptics";
import { composerRingFrameRef } from "../../ambiance/composerRing";
import { useSettings } from "../../hooks/useSettings";
import { useComposerDictation } from "../../hooks/useComposerDictation";
import { readDictationBrowserCapability } from "../../dictation/realtimeTranscription";
import { requireEnvironmentConnection } from "../../environments/runtime";
import { useStore } from "../../store";
import { ProviderUsageResetButton } from "../ProviderUsageResetButton";
import { dictationStatusQueryOptions } from "../../lib/dictationReactQuery";
import { domSnapshot, mobileDebugLog } from "../../lib/mobileDebugLog";

function isSameComposerDraftTarget(
  left: ComposerThreadTarget,
  right: ComposerThreadTarget,
): boolean {
  if (typeof left === "string" || typeof right === "string") {
    return left === right;
  }
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}
function getPENDING_ANSWER_PLACEHOLDER() {
  return uiText("Type an answer, or leave blank to use the selection");
}
/** Add/remove motion for composer-owned lists (queued messages, attachments).
 * Matches --duration-base with the style guide's ease-out curve; auto-animate
 * already honours prefers-reduced-motion. */
/** In-composer panels (approval, question, plan ready) share one surface and
 * one entrance; keyed wrappers replay it when a new request replaces the last. */
const COMPOSER_PANEL_CLASS_NAME =
  "animate-enter-rise rounded-t-[calc(var(--radius-2xl)-2px)] border-b border-border-subtle bg-muted/20";
const COMPOSER_LIST_ANIMATION = {
  duration: 160,
  easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
} as const;

/** Exact ownership identity for an editor and every asynchronous save it starts. */
export function buildSubagentConcurrencyEditorKey(input: {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  instanceId: ProviderInstanceId;
  draftId: DraftId | null | undefined;
  isServerThread: boolean;
}): string {
  return JSON.stringify([
    input.environmentId,
    input.threadId,
    input.instanceId,
    input.draftId ?? null,
    input.isServerThread,
  ]);
}
// React clears a queued follow-up draft immediately after submit. Retain the
// harmless Send affordance across the ordinary double-click/tap window so the
// same pointer coordinates cannot turn into the destructive Stop action
// between clicks. This state belongs to ChatComposer because mobile submission
// swaps the keyboard overlay action for the footer action without unmounting
// the composer itself.
const POST_SUBMIT_INTERRUPT_GUARD_MS = 500;
const COMPOSER_FLOATING_LAYER_SELECTOR = [
  '[data-slot="popover-popup"]',
  '[data-slot="menu-popup"]',
  '[data-slot="select-popup"]',
  '[data-slot="combobox-popup"]',
  '[data-slot="autocomplete-popup"]',
  '[data-slot="drawer-popup"]',
  '[data-slot="sheet-popup"]',
].join(",");

const extendReplacementRangeForTrailingSpace = (
  text: string,
  rangeEnd: number,
  replacement: string,
): number => {
  if (!replacement.endsWith(" ")) {
    return rangeEnd;
  }
  return text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
};

function isInsideComposerFloatingLayer(element: Element): boolean {
  return element.closest(COMPOSER_FLOATING_LAYER_SELECTOR) !== null;
}

const ComposerFooterPrimaryActions = memo(function ComposerFooterPrimaryActions(props: {
  compact: boolean;
  activeContextWindow: ReturnType<typeof deriveLatestContextWindowSnapshot>;
  accountRateLimits: ServerProvider["accountRateLimits"] | null;
  quotaStatus: AccountQuotaStatus | undefined;
  quotaContext?: ProviderQuotaContext | undefined;
  geminiQuotaTarget?: GeminiQuotaTarget | undefined;
  usageResetAction: ReactNode;
  subagentConcurrency?: SubagentConcurrencyPresentation | null;
  codexContextWindow?: CodexContextWindowPresentation | null;
  sessionRailVisible: boolean;
  onShowSessionRail?: () => void;
  pendingAction: {
    questionIndex: number;
    isLastQuestion: boolean;
    canAdvance: boolean;
    isResponding: boolean;
    isComplete: boolean;
  } | null;
  isRunning: boolean;
  recoveryStopAvailable?: boolean | undefined;
  connectingStopAvailable?: boolean | undefined;
  pinnedStopAvailable?: boolean | undefined;
  stopInFlight?: boolean | undefined;
  isSendBusy: boolean;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  hasSendableContent: boolean;
  postSubmitInterruptGuardActive: boolean;
  pendingStatusLabel: string | null;
  isQueueEditing?: boolean;
  dictationAction: ReactNode;
  preserveComposerFocusOnPointerDown?: boolean;
  onArmPostSubmitInterruptGuard: () => void;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void;
}) {
  return (
    <>
      {(props.activeContextWindow ||
        props.accountRateLimits ||
        props.quotaStatus ||
        props.quotaContext) &&
      !props.sessionRailVisible ? (
        <ContextWindowMeter
          usage={props.activeContextWindow}
          accountRateLimits={props.accountRateLimits}
          quotaStatus={props.quotaStatus}
          quotaContext={props.quotaContext}
          geminiQuotaTarget={props.geminiQuotaTarget}
          subagentConcurrency={props.subagentConcurrency}
          codexContextWindow={props.codexContextWindow}
          {...(props.onShowSessionRail ? { onShowOnSide: props.onShowSessionRail } : {})}
        />
      ) : null}
      {props.pendingStatusLabel ? (
        <span className="text-muted-foreground text-xs">{props.pendingStatusLabel}</span>
      ) : null}
      {!props.sessionRailVisible ? props.usageResetAction : null}
      {props.dictationAction}
      <ComposerPrimaryActions
        compact={props.compact}
        pendingAction={props.pendingAction}
        isRunning={props.isRunning}
        recoveryStopAvailable={props.recoveryStopAvailable}
        connectingStopAvailable={props.connectingStopAvailable}
        pinnedStopAvailable={props.pinnedStopAvailable}
        stopInFlight={props.stopInFlight}
        isSendBusy={props.isSendBusy}
        isQueueEditing={props.isQueueEditing ?? false}
        isConnecting={props.isConnecting}
        isEnvironmentUnavailable={props.isEnvironmentUnavailable}
        hasSendableContent={props.hasSendableContent}
        postSubmitInterruptGuardActive={props.postSubmitInterruptGuardActive}
        preserveComposerFocusOnPointerDown={props.preserveComposerFocusOnPointerDown ?? false}
        onArmPostSubmitInterruptGuard={props.onArmPostSubmitInterruptGuard}
        onPreviousPendingQuestion={props.onPreviousPendingQuestion}
        onInterrupt={props.onInterrupt}
      />
    </>
  );
});

// --------------------------------------------------------------------------
// Handle exposed to ChatView
// --------------------------------------------------------------------------

export interface ChatComposerHandle {
  /** Apply the same draft and provider checks as paste and the file picker. */
  attachFiles: (files: File[]) => void;
  focusAtEnd: () => void;
  focusAt: (cursor: number) => void;
  openModelPicker: () => void;
  /** Opens the model options menu (effort, Fast, Daybreak, mode, …). */
  openModelOptions: () => void;
  toggleModelPicker: () => void;
  isModelPickerOpen: () => boolean;
  readDebugState: () => {
    activeThreadId: ThreadId | null;
    phase: SessionPhase;
    selectedProvider: ProviderDriverKind;
    selectedInstanceId: ProviderInstanceId;
    selectedModelSelection: ModelSelection;
    composerEditorDisabled: boolean;
    composerFocusRequestRevision: number;
    isComposerFocused: boolean;
    isOnScreenKeyboardDevice: boolean;
    isComposerCollapsedMobile: boolean;
    isSendBusy: boolean;
    isConnecting: boolean;
    editor: ReturnType<ComposerPromptEditorHandle["readDebugState"]> | null;
  };
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
  };
  /** Reset composer cursor/trigger/highlight after external prompt mutations (e.g. onSend). */
  resetCursorState: (options?: {
    cursor?: number;
    prompt?: string;
    detectTrigger?: boolean;
  }) => void;
  /** Show a blocked Cafe Secret send for the exact prompt that was refused. */
  reportCafeSecretIssue: (issue: CafeSecretSendIssue, prompt: string) => void;
  /** Get the current prompt/effort/model state for use in send. */
  getSendContext: () => {
    prompt: string;
    images: ComposerImageAttachment[];
    files: ComposerFileAttachment[];
    selectedPromptEffort: string | null;
    selectedModelOptionsForDispatch: unknown;
    selectedModelSelection: ModelSelection;
    selectedProvider: ProviderDriverKind;
    selectedModel: string;
    selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
    subagentLimits?: SubagentLimits;
    codexContextWindowOverride?: number | null;
    codexPostTurnPercent?: number | null;
    deliveryPriority?: ProviderDeliveryPriority;
    axiomWebEnabled?: boolean;
    axiomMcpRevision?: number | undefined;
    axiomCommand?: AxiomCommand | undefined;
  };
}

export interface FollowUpQueueViewItem {
  id: string;
  preview: string;
  promptText: string;
  images: readonly ComposerImageAttachment[];
  files?: readonly ChatFileAttachment[];
  environmentId?: EnvironmentId;
  canEdit?: boolean;
  canDispatch?: boolean;
  canRetryDelivery?: boolean;
  queuedAt: string;
  expanded: boolean;
  canExpand: boolean;
  blockedReason: string | null;
  /**
   * How the blocked reason reads: red for a failed send, amber when the user
   * has a decision to make, grey when the row is only held. Defaults to red.
   */
  blockedTone?: "error" | "attention" | "muted";
  automaticSteerRetry?: {
    readonly nonSteerableTurnKind: "review" | "compact" | null;
    readonly dispatchFailed?: true;
  } | null;
}

export interface SteeringFollowUpViewItem {
  id: string;
  preview: string;
  promptText: string;
  dispatchedAt: string;
  files?: readonly ChatFileAttachment[];
  environmentId?: EnvironmentId;
  deliveryStatus?: "sending" | "received" | "waiting" | "waiting-for-compaction" | "steering";
}

const STEERING_DELIVERY_PRESENTATION = {
  sending: {
    get label() {
      return uiText("Sending");
    },
    get description() {
      return uiText("Sending your message. Waiting for Codex to confirm receipt.");
    },
  },
  received: {
    get label() {
      return uiText("Accepted");
    },
    get description() {
      return uiText("Codex received your message. Waiting for it to pick it up.");
    },
  },
  waiting: {
    get label() {
      return uiText("Waiting");
    },
    get description() {
      return uiText("Codex received your message and hasn''t picked it up yet.");
    },
  },
  "waiting-for-compaction": {
    get label() {
      return uiText("Waiting for compaction");
    },
    get description() {
      return uiText(
        "Codex is compacting this turn. Your message is preserved while delivery waits.",
      );
    },
  },
  steering: {
    get label() {
      return uiText("Steering");
    },
    get description() {
      return uiText("Waiting for the provider to pick up your message.");
    },
  },
} as const;

function queuedMessageCountLabel(count: number): string | null {
  if (count <= 0) return null;
  return uiText("{count, plural, one {# message queued} other {# messages queued}}", { count });
}

function queuedAutomaticSteerCountLabel(items: readonly FollowUpQueueViewItem[]): string | null {
  const automaticSteerItems = items.filter((item) => item.automaticSteerRetry != null);
  if (automaticSteerItems.length === 0) {
    return null;
  }

  if (automaticSteerItems.length === 1) {
    if (automaticSteerItems[0]?.blockedReason) return uiText("1 steer needs attention");
    const kind = automaticSteerItems[0]?.automaticSteerRetry?.nonSteerableTurnKind;
    return kind === "compact"
      ? uiText("1 steer waiting for compaction")
      : kind === "review"
        ? uiText("1 steer waiting for review")
        : uiText("1 follow-up requeued");
  }

  return uiText("{count, plural, one {# steer waiting} other {# steers waiting}}", {
    count: automaticSteerItems.length,
  });
}

function steeringCountLabel(count: number): string | null {
  if (count <= 0) return null;
  return uiText("{count, plural, one {# message steering} other {# messages steering}}", { count });
}

type QueueStatusTone = "error" | "attention" | "muted";

const QUEUE_STATUS_TONE_CLASS: Record<QueueStatusTone, string> = {
  error: "text-status-error-foreground",
  attention: "text-status-attention-foreground",
  muted: "text-muted-foreground",
};

const QUEUE_STATUS_TONE_ICON: Record<QueueStatusTone, typeof CircleAlertIcon> = {
  error: CircleAlertIcon,
  attention: TriangleAlertIcon,
  muted: CirclePauseIcon,
};

/**
 * What an automatic steer retry is waiting for, or null when it is not
 * waiting. A blocked retry is not waiting: its row shows the blocked reason.
 */
function automaticSteerRetryStatus(item: FollowUpQueueViewItem): {
  readonly ariaLabel: string;
  readonly label: string;
  readonly title: string;
} | null {
  if (item.automaticSteerRetry && item.blockedReason !== null) {
    return null;
  }
  const kind = item.automaticSteerRetry?.nonSteerableTurnKind ?? null;
  if (kind === null && item.automaticSteerRetry != null) {
    return {
      ariaLabel: uiText("Follow-up requeued for the next turn"),
      label: uiText("Requeued"),
      title: uiText(
        "This follow-up is queued. Cafe Code will send it automatically when the current turn ends.",
      ),
    };
  }
  if (kind === null) {
    return null;
  }

  if (kind === "compact") {
    return {
      ariaLabel: uiText("Queued steer waiting for Codex context compaction"),
      label: uiText("Waiting for compaction"),
      title: uiText(
        "Codex is compacting the active turn; Cafe Code will retry this steer automatically when compaction finishes.",
      ),
    };
  }

  return {
    ariaLabel: uiText("Queued steer waiting for Codex review"),
    label: uiText("Waiting for review"),
    title: uiText(
      "Codex is reviewing the active turn; Cafe Code will send this follow-up automatically when the active turn is ready.",
    ),
  };
}

function RelayAwarePreviewImage({
  src,
  alt,
  className,
}: {
  readonly src: string;
  readonly alt: string;
  readonly className: string;
}) {
  const uiLocale = useUiLocale();
  const resolved = useRelayImageResource(src, { maxBytes: CHAT_IMAGE_MAX_BYTES });
  if (!resolved.src) {
    return (
      <div className="flex h-full min-h-16 w-full items-center justify-center px-1 text-center text-2xs text-muted-foreground">
        {resolved.failed ? alt : uiText("Loading…", undefined, undefined, uiLocale)}
      </div>
    );
  }
  return <img src={resolved.src} alt={alt} className={className} />;
}

export function FollowUpQueueShelf(props: {
  attached?: boolean;
  items: readonly FollowUpQueueViewItem[];
  steeringItems?: readonly SteeringFollowUpViewItem[];
  paused?: boolean | undefined;
  actionLabel: string;
  actionTitle: string;
  onToggleExpanded: (itemId: string) => void;
  onAction: (itemId: string) => void;
  onRemove: (itemId: string) => void;
  onEdit?: ((itemId: string) => void) | undefined;
  onResume?: (() => void) | undefined;
  onClear: () => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const steeringItems = props.steeringItems ?? [];
  const [rowsRef] = useAutoAnimate<HTMLDivElement>(COMPOSER_LIST_ANIMATION);
  if (props.items.length === 0 && steeringItems.length === 0) {
    return null;
  }
  const automaticSteerCount = props.items.filter((item) => item.automaticSteerRetry != null).length;
  const shelfLabel = [
    uiPresentation.queuedMessageCountLabel(props.items.length - automaticSteerCount),
    uiPresentation.queuedAutomaticSteerCountLabel(props.items),
    uiPresentation.steeringCountLabel(steeringItems.length),
  ]
    .filter((label): label is string => label !== null)
    .join(", ");

  return (
    <div
      className={cn(
        "cafe-followup-queue relative animate-enter-rise overflow-hidden rounded-2xl border border-border bg-card/80 px-3 py-2 text-sm backdrop-blur-sm",
        props.attached ? "rounded-b-none border-b-0" : "mb-2",
      )}
      data-cafe-followup-queue="true"
    >
      <div className="relative z-10 flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2 text-muted-foreground text-xs font-medium">
          <span className="truncate">{shelfLabel}</span>
          {props.paused === true && props.items.length > 0 ? (
            <span
              className="inline-flex shrink-0 items-center rounded-md border border-status-attention/30 bg-status-attention/10 px-1.5 py-0.5 text-2xs font-medium text-status-attention-foreground"
              data-cafe-followup-queue-paused="true"
            >
              {uiText("Paused", undefined, undefined, uiLocale)}
            </span>
          ) : null}
        </div>
        {props.items.length > 0 ? (
          <div className="flex shrink-0 items-center gap-1">
            {props.paused === true && props.onResume ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 shrink-0 px-2 text-xs"
                onClick={props.onResume}
              >
                {uiText("Resume", undefined, undefined, uiLocale)}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 px-2 text-muted-foreground hover:text-foreground"
              onClick={props.onClear}
            >
              {uiText("Clear", undefined, undefined, uiLocale)}
            </Button>
          </div>
        ) : null}
      </div>
      <div ref={rowsRef} className="relative z-10 mt-1.5 grid gap-1">
        {steeringItems.map((item) => {
          const status =
            uiPresentation.STEERING_DELIVERY_PRESENTATION[item.deliveryStatus ?? "steering"];
          return (
            <div
              key={item.id}
              className="rounded-xl border border-border-subtle bg-muted/20 p-2"
              data-cafe-followup-steering="true"
              aria-label={uiText(
                "Follow-up steering into active turn",
                undefined,
                undefined,
                uiLocale,
              )}
            >
              <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
                <span
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground"
                  aria-hidden="true"
                >
                  <Spinner aria-hidden="true" className="size-4" />
                </span>
                <div
                  className="min-w-0 truncate text-left text-muted-foreground"
                  title={item.promptText.trim().length > 0 ? item.promptText : item.preview}
                >
                  <ChatInlineText text={item.preview} composer />
                </div>
                <span
                  className="shrink-0 whitespace-nowrap text-muted-foreground text-xs"
                  role="status"
                  title={status.description}
                  data-steering-status={item.deliveryStatus ?? "steering"}
                >
                  {status.label}
                </span>
              </div>
              {item.files && item.environmentId && item.files.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1">
                  {item.files.map((attachment) => (
                    <FileAttachmentPill
                      key={attachment.id}
                      attachment={attachment}
                      environmentId={item.environmentId!}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
        {props.items.map((item) => {
          const retryStatus = uiPresentation.automaticSteerRetryStatus(item);
          // Automatic steer retries are delivered by Cafe (or explicitly via
          // Retry delivery), so they never offer a manual send or edit.
          const automaticSteer = item.automaticSteerRetry != null;
          // One status line per row. A blocked reason wins; otherwise an
          // automatic retry reports what it is waiting for. Ready rows show none.
          const rowStatus: {
            readonly tone: QueueStatusTone;
            readonly Icon: typeof CircleAlertIcon;
            readonly text: string;
            readonly title: string | undefined;
            readonly ariaLabel: string | undefined;
          } | null = item.blockedReason
            ? {
                tone: item.blockedTone ?? "error",
                Icon: QUEUE_STATUS_TONE_ICON[item.blockedTone ?? "error"],
                text: item.blockedReason,
                title: undefined,
                ariaLabel: undefined,
              }
            : retryStatus
              ? {
                  tone: "muted",
                  Icon: ClockIcon,
                  text: retryStatus.label,
                  title: retryStatus.title,
                  ariaLabel: retryStatus.ariaLabel,
                }
              : null;
          const editSecondaryAction =
            !automaticSteer && item.canEdit !== false && props.onEdit
              ? {
                  label: uiText("Edit", undefined, undefined, uiLocale),
                  icon: PencilIcon,
                  tone: "neutral" as const,
                  onTrigger: () => props.onEdit?.(item.id),
                }
              : undefined;
          const swipeLeftAction: SwipeRowActionConfig | undefined = item.automaticSteerRetry
            ?.dispatchFailed
            ? {
                label: uiText("Retry", undefined, undefined, uiLocale),
                icon: RotateCcwIcon,
                tone: "primary",
                disabled: item.canRetryDelivery !== true,
                onTrigger: () => props.onAction(item.id),
              }
            : automaticSteer
              ? undefined
              : {
                  label: props.actionLabel,
                  icon: CornerDownLeftIcon,
                  tone: "primary",
                  disabled: item.canDispatch === false,
                  onTrigger: () => props.onAction(item.id),
                  ...(editSecondaryAction ? { secondaryAction: editSecondaryAction } : {}),
                };
          return (
            <SwipeableRow
              key={item.id}
              {...(swipeLeftAction ? { leftAction: swipeLeftAction } : {})}
              rightAction={{
                label: uiText("Remove", undefined, undefined, uiLocale),
                icon: Trash2Icon,
                tone: "destructive",
                onTrigger: () => props.onRemove(item.id),
              }}
            >
              <div
                className="rounded-xl border border-border-subtle bg-background/40 p-2"
                data-cafe-followup-item={rowStatus?.tone ?? "ready"}
              >
                <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2">
                  {item.canExpand ? (
                    <button
                      type="button"
                      className="focus-ring inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-(--duration-fast) hover:bg-accent hover:text-foreground"
                      aria-label={
                        item.expanded
                          ? uiText("Collapse queued message", undefined, undefined, uiLocale)
                          : uiText("Expand queued message", undefined, undefined, uiLocale)
                      }
                      aria-expanded={item.expanded}
                      onClick={() => props.onToggleExpanded(item.id)}
                    >
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={cn(
                          "size-4 transition-transform duration-(--duration-fast) ease-out",
                          item.expanded && "rotate-90",
                        )}
                      />
                    </button>
                  ) : (
                    <span className="size-6 shrink-0" aria-hidden="true" />
                  )}
                  <div className="grid min-w-0 gap-0.5 pt-0.5">
                    <button
                      type="button"
                      className="min-w-0 truncate text-left text-muted-foreground transition-colors data-[expandable=false]:cursor-default data-[expandable=true]:hover:text-foreground"
                      data-expandable={item.canExpand ? "true" : "false"}
                      onClick={() => {
                        if (item.canExpand) {
                          props.onToggleExpanded(item.id);
                        }
                      }}
                      title={item.canExpand ? item.preview : undefined}
                    >
                      <ChatInlineText text={item.preview} composer />
                    </button>
                    {rowStatus ? (
                      <span
                        className={cn(
                          "flex min-w-0 items-start gap-1.5 text-xs",
                          QUEUE_STATUS_TONE_CLASS[rowStatus.tone],
                        )}
                        data-cafe-followup-status={rowStatus.tone}
                        title={rowStatus.title}
                        aria-label={rowStatus.ariaLabel}
                      >
                        <rowStatus.Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                        <span className="min-w-0 [overflow-wrap:anywhere]">{rowStatus.text}</span>
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {item.automaticSteerRetry?.dispatchFailed ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        title={uiText(
                          "Retry delivery of this exact message and its attachments.",
                          undefined,
                          undefined,
                          uiLocale,
                        )}
                        disabled={item.canRetryDelivery !== true}
                        onClick={() => props.onAction(item.id)}
                      >
                        <RotateCcwIcon aria-hidden="true" />
                        {uiText("Retry delivery", undefined, undefined, uiLocale)}
                      </Button>
                    ) : automaticSteer ? null : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="cafe-followup-steer-button transition-colors"
                        title={props.actionTitle}
                        disabled={item.canDispatch === false}
                        onClick={() => props.onAction(item.id)}
                      >
                        <CornerDownLeftIcon aria-hidden="true" />
                        {props.actionLabel}
                      </Button>
                    )}
                    {!automaticSteer && item.canEdit !== false && props.onEdit ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="text-muted-foreground [@media(hover:none)_and_(pointer:coarse)]:hidden"
                        aria-label={uiText("Edit queued message", undefined, undefined, uiLocale)}
                        onClick={() => props.onEdit?.(item.id)}
                      >
                        <PencilIcon aria-hidden="true" />
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="text-muted-foreground hover:text-destructive-foreground [@media(hover:none)_and_(pointer:coarse)]:hidden"
                      aria-label={uiText("Remove queued message", undefined, undefined, uiLocale)}
                      onClick={() => props.onRemove(item.id)}
                    >
                      <Trash2Icon aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                {item.files && item.environmentId && item.files.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {item.files.map((attachment) => (
                      <FileAttachmentPill
                        key={attachment.id}
                        attachment={attachment}
                        environmentId={item.environmentId!}
                      />
                    ))}
                  </div>
                ) : null}
                {item.canExpand && item.expanded ? (
                  <div className="mt-2 grid animate-enter-rise gap-2 rounded-lg border border-border-subtle bg-background/60 p-2">
                    {item.images.length > 0 ? (
                      <div className="grid max-h-40 grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-3">
                        {item.images.map((image) => (
                          <div
                            key={image.id}
                            className="overflow-hidden rounded-lg border border-border bg-background"
                          >
                            {image.previewUrl ? (
                              <button
                                type="button"
                                className="block h-full w-full cursor-zoom-in"
                                aria-label={uiText(
                                  "Preview queued image {value0}",
                                  {
                                    value0: image.name,
                                  },
                                  undefined,
                                  uiLocale,
                                )}
                                onClick={() => {
                                  const preview = buildExpandedImagePreview(item.images, image.id);
                                  if (!preview) return;
                                  props.onExpandImage(preview);
                                }}
                              >
                                <RelayAwarePreviewImage
                                  src={image.previewUrl}
                                  alt={image.name}
                                  className="block h-24 w-full object-cover"
                                />
                              </button>
                            ) : (
                              <div className="flex min-h-20 items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground">
                                {image.name}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <textarea
                      readOnly
                      aria-label={uiText("Queued message prompt", undefined, undefined, uiLocale)}
                      value={item.promptText.trim().length > 0 ? item.promptText : item.preview}
                      className="max-h-36 min-h-20 w-full resize-none overflow-y-auto rounded-md border border-border-subtle bg-background/40 p-2 text-muted-foreground text-xs leading-5 outline-none [overflow-wrap:anywhere]"
                      onChange={() => undefined}
                    />
                  </div>
                ) : null}
              </div>
            </SwipeableRow>
          );
        })}
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------
// Props
// --------------------------------------------------------------------------

export interface ChatComposerProps extends ComposerInteractionCallbacks {
  composerDraftTarget: ScopedThreadRef | DraftId;
  environmentId: EnvironmentId;
  routeKind: "server" | "draft";
  routeThreadRef: ScopedThreadRef;
  draftId: DraftId | null;

  // Thread context
  activeThreadId: ThreadId | null;
  activeThreadEnvironmentId: EnvironmentId | undefined;
  activeThread: Thread | undefined;
  isServerThread: boolean;
  isLocalDraftThread: boolean;

  // Session phase
  phase: SessionPhase;
  /** Exact owned recovery/context only; never substitutes for the root phase. */
  recoveryStopAvailable?: boolean | undefined;
  connectingStopAvailable?: boolean | undefined;
  backgroundStopAvailable?: boolean | undefined;
  stopInFlight?: boolean | undefined;
  isConnecting: boolean;
  isSendBusy: boolean;
  environmentUnavailable: {
    readonly label: string;
    readonly connectionState: "connecting" | "disconnected" | "error";
  } | null;

  // Pending approvals / inputs
  activePendingApproval: PendingApproval | null;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInput[];
  activePendingProgress: {
    questionIndex: number;
    isLastQuestion: boolean;
    canAdvance: boolean;
    customAnswer: string;
    activeQuestion: { id: string; multiSelect?: boolean | undefined } | null;
  } | null;
  activePendingResolvedAnswers: Record<string, unknown> | null;
  activePendingIsResponding: boolean;
  activePendingAutoResolutionSnoozed: boolean;
  activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
  activePendingQuestionIndex: number;
  respondingRequestIds: ApprovalRequestId[];

  // Plan
  activePlan: ActivePlanState | null;
  activeSubagents?: ReadonlyArray<WorkLogEntry>;
  sidebarProposedPlan: LatestProposedPlanState | null;
  planSidebarOpen: boolean;
  sessionRailVisible?: boolean;
  onShowSessionRail?: () => void;
  goalControlsSupported: boolean;
  scheduledFollowups?: ScheduledFollowupsContext | undefined;
  providerTasks?: ProviderTasksContext | undefined;
  activity?: ChatActivityPresentation | null | undefined;
  activityStartedAt?: string | null | undefined;
  onFocusSessionRail?: (() => void) | undefined;

  // Mode

  // Provider / model
  lockedProvider: ProviderDriverKind | null;
  providerStatuses: ServerProvider[];
  activeProjectDefaultModelSelection: ModelSelection | null | undefined;
  skillsProjectId?: ProjectId | null;
  activeThreadModelSelection: ModelSelection | null | undefined;

  // Context window
  activeThreadActivities: Thread["activities"] | undefined;

  // Misc
  settings: UnifiedSettings;
  keybindings: ResolvedKeybindingsConfig;
  gitCwd: string | null;
  followUpQueueItems: readonly FollowUpQueueViewItem[];
  steeringFollowUpItems: readonly SteeringFollowUpViewItem[];
  followUpQueuePaused?: boolean | undefined;
  followUpQueueActionLabel: string;
  followUpQueueActionTitle: string;

  // Refs the parent needs kept in sync
  promptRef: React.RefObject<string>;
  composerImagesRef: React.RefObject<ComposerImageAttachment[]>;
  composerRef: React.RefObject<ChatComposerHandle | null>;

  // Scroll
  shouldAutoScrollRef: React.RefObject<boolean>;
  scheduleStickToBottom: () => void;

  // Callbacks
  onSend: (e?: { preventDefault: () => void }) => void | Promise<void>;
  onSteer: (e?: { preventDefault: () => void }) => void | Promise<void>;
  onToggleFollowUpQueueItem: (itemId: string) => void;
  onActivateFollowUpQueueItem: (itemId: string) => void;
  onRemoveFollowUpQueueItem: (itemId: string) => void;
  onEditFollowUpQueueItem?: ((itemId: string) => void) | undefined;
  queueEditing?: boolean | undefined;
  onSaveQueueEdit?: (() => void) | undefined;
  onCancelQueueEdit?: (() => void) | undefined;
  onResumeFollowUpQueue?: (() => void) | undefined;
  onClearFollowUpQueue: () => void;
  onInterrupt: () => void;
  onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<void>;
  onSelectActivePendingUserInputOption: (questionId: string, optionLabel: string) => void;
  onAdvanceActivePendingUserInput: () => void;
  onSkipActivePendingUserInputQuestion: (requestId: ApprovalRequestId, questionId: string) => void;
  onDismissActivePendingUserInput: (requestId: ApprovalRequestId) => void;
  onPreviousActivePendingUserInputQuestion: () => void;
  onChangeActivePendingUserInputCustomAnswer: (
    questionId: string,
    value: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
  ) => void;
  onSnoozeActivePendingUserInput: () => void;

  onProviderModelSelect: (
    instanceId: ProviderInstanceId,
    model: string,
    options?: ModelSelection["options"],
  ) => void;
  togglePlanSidebar: () => void;
  onOpenGoalDialog: () => void;
  onOpenSubagentDetail?: (workEntry: WorkLogEntry, trigger: HTMLButtonElement) => void;

  focusComposer: () => void;
  scheduleComposerFocus: () => void;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}

// --------------------------------------------------------------------------
// Component
// --------------------------------------------------------------------------

export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const uiLocale = useUiLocale();
  const uiPresentation = useUiPresentation(UI_PRESENTATION_SOURCES);

  const {
    composerDraftTarget,
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    activeThreadId,
    activeThreadEnvironmentId: _activeThreadEnvironmentId,
    activeThread,
    isServerThread,
    isLocalDraftThread: _isLocalDraftThread,
    phase,
    recoveryStopAvailable = false,
    connectingStopAvailable = false,
    backgroundStopAvailable = false,
    stopInFlight = false,
    isConnecting,
    isSendBusy,
    environmentUnavailable,
    activePendingApproval,
    pendingApprovals,
    pendingUserInputs,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    activePendingAutoResolutionSnoozed,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    respondingRequestIds,
    activePlan,
    activeSubagents = [],
    sidebarProposedPlan,
    planSidebarOpen,
    sessionRailVisible = false,
    onShowSessionRail,
    scheduledFollowups,
    providerTasks,
    activity,
    activityStartedAt,
    onFocusSessionRail,
    goalControlsSupported,
    lockedProvider,
    providerStatuses,
    activeProjectDefaultModelSelection,
    skillsProjectId,
    activeThreadModelSelection,
    activeThreadActivities,
    settings,
    keybindings,
    gitCwd,
    followUpQueueItems,
    steeringFollowUpItems,
    followUpQueuePaused,
    followUpQueueActionLabel,
    followUpQueueActionTitle,
    promptRef,
    composerRef,
    composerImagesRef,
    shouldAutoScrollRef,
    scheduleStickToBottom,
    onSend,
    onSteer,
    onToggleFollowUpQueueItem,
    onActivateFollowUpQueueItem,
    onRemoveFollowUpQueueItem,
    onResumeFollowUpQueue,
    onClearFollowUpQueue,
    onInterrupt,
    onRespondToApproval,
    onRespondToInteraction,
    onResolveInteractionUrl,
    onSelectActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    onSkipActivePendingUserInputQuestion,
    onDismissActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
    onChangeActivePendingUserInputCustomAnswer,
    onSnoozeActivePendingUserInput,
    onProviderModelSelect,
    togglePlanSidebar,
    onOpenGoalDialog,
    onOpenSubagentDetail,
    focusComposer,
    scheduleComposerFocus,
    setThreadError,
    onExpandImage,
  } = props;

  // ------------------------------------------------------------------
  // Store subscriptions (prompt / images)
  // ------------------------------------------------------------------
  const composerDraft = useComposerThreadDraft(composerDraftTarget);
  const prompt = composerDraft.prompt;
  const composerImages = composerDraft.images;
  const composerFiles = composerDraft.files;
  const [fileDraftPersistenceFailed, setFileDraftPersistenceFailed] = useState(false);
  const [optimizingImageCount, setOptimizingImageCount] = useState(0);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const latestComposerOwnerRef = useRef<{
    target: ComposerThreadTarget;
    threadId: ThreadId | null;
  }>({
    target: composerDraftTarget,
    threadId: activeThreadId,
  });
  latestComposerOwnerRef.current = {
    target: composerDraftTarget,
    threadId: activeThreadId,
  };
  useEffect(() => {
    if (composerDraft.nativeInstanceId || composerFiles.length === 0) {
      setFileDraftPersistenceFailed(false);
      return;
    }
    setFileDraftPersistenceFailed(!flushComposerDraftPersistence());
  }, [composerDraft.nativeInstanceId, composerFiles]);
  const blockedComposerFiles = composerFiles.some(
    (file) =>
      file.status !== "ready" ||
      file.environmentId !== environmentId ||
      file.targetThreadId !== activeThreadId,
  );
  const nonPersistedComposerImageIds = composerDraft.nonPersistedImageIds;

  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const removeComposerDraftImage = useComposerDraftStore((store) => store.removeImage);
  const clearComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.clearPersistedAttachments,
  );
  const syncComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.syncPersistedAttachments,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);

  // ------------------------------------------------------------------
  // Model state
  // ------------------------------------------------------------------
  // Instance-aware projection of the wire provider list. One entry per
  // configured instance (default built-in + any custom `providerInstances.*`),
  // sorted default-first per driver kind for a stable picker order.
  const providerInstanceEntries = useMemo<ReadonlyArray<ProviderInstanceEntry>>(
    () => sortProviderInstanceEntries(deriveProviderInstanceEntries(providerStatuses)),
    [providerStatuses],
  );
  const selectedProviderByThreadId = composerDraft.activeProvider ?? null;
  const threadProvider =
    activeThread?.session?.providerInstanceId ??
    activeThreadModelSelection?.instanceId ??
    activeProjectDefaultModelSelection?.instanceId ??
    null;
  const explicitSelectedInstanceId = selectedProviderByThreadId ?? threadProvider;

  const unlockedSelectedProvider =
    resolveProviderDriverKindForInstanceSelection(
      providerInstanceEntries,
      providerStatuses,
      explicitSelectedInstanceId,
    ) ??
    (explicitSelectedInstanceId
      ? settings.providerInstances?.[explicitSelectedInstanceId]?.driver
      : undefined) ??
    ProviderDriverKind.make("codex");
  const selectedProvider: ProviderDriverKind = lockedProvider ?? unlockedSelectedProvider;
  const lockedContinuationGroupKey = useMemo((): string | null => {
    if (!lockedProvider || !activeThread) return null;
    const lockedInstanceId =
      activeThread.session?.providerInstanceId ?? activeThreadModelSelection?.instanceId;
    if (!lockedInstanceId) return null;
    return (
      providerInstanceEntries.find((entry) => entry.instanceId === lockedInstanceId)
        ?.continuationGroupKey ?? null
    );
  }, [
    activeThread,
    activeThreadModelSelection?.instanceId,
    lockedProvider,
    providerInstanceEntries,
  ]);

  // Resolve which configured instance the composer is currently targeting.
  // Priority:
  //   1. The composer draft's `activeProvider` — the user's unsaved pick
  //      from the model picker (must win, otherwise the UI appears to
  //      ignore picker selections).
  //   2. Active/retained session's provider instance id (`sessionInstanceId`).
  //   3. Thread's persisted instance id (server-side saved selection).
  //   4. The global default provider from settings.
  //   5. Project default's instance id.
  //   6. First enabled entry matching the current driver kind.
  //   7. First enabled entry overall / default instance for the kind.
  //
  const selectedInstanceId = useMemo<ProviderInstanceId>(() => {
    return resolveComposerProviderInstance({
      entries: providerInstanceEntries,
      configuredInstances: settings.providerInstances,
      activeProvider: composerDraft.activeProvider,
      sessionInstanceId: activeThread?.session?.providerInstanceId,
      threadInstanceId: activeThreadModelSelection?.instanceId,
      defaultInstanceId: settings.defaultProviderInstanceId,
      projectInstanceId: activeProjectDefaultModelSelection?.instanceId,
      selectedProvider,
      lockedProvider,
      lockedContinuationGroupKey,
    });
  }, [
    activeProjectDefaultModelSelection?.instanceId,
    activeThread?.session?.providerInstanceId,
    activeThreadModelSelection?.instanceId,
    composerDraft.activeProvider,
    explicitSelectedInstanceId,
    lockedContinuationGroupKey,
    lockedProvider,
    providerInstanceEntries,
    selectedProvider,
    settings.defaultProviderInstanceId,
    settings.providerInstances,
  ]);

  const { modelOptions: composerModelOptions, selectedModel } = useEffectiveComposerModelState({
    threadRef: composerDraftTarget,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    threadModelSelection: activeThreadModelSelection,
    projectModelSelection: activeProjectDefaultModelSelection,
    settings,
  });
  // Model traits are scoped to the configured provider instance, not merely
  // the driver kind. Two Codex accounts may intentionally use different Sol
  // efforts; reading the default `codex` bucket for a custom account can show
  // Ultra while dispatching that account's default Low effort after a refresh.
  // Exact lookup keeps display and outbound `ModelSelection` aligned.
  const selectedComposerModelOptions = composerModelOptions?.[selectedInstanceId];

  // A missing or disabled custom account must never silently route content
  // through the picker's fallback driver while provider discovery is pending.
  const requestedInstanceId = explicitSelectedInstanceId ?? selectedInstanceId;
  const requestedProvider = providerStatuses.find(
    (provider) => provider.instanceId === requestedInstanceId,
  );
  const configuredDriver = settings.providerInstances?.[requestedInstanceId]?.driver;
  const unresolvedProvider =
    !requestedProvider &&
    !configuredDriver &&
    !Object.hasOwn(settings.providers, requestedInstanceId) &&
    !activeThread?.session?.provider;
  const serverInstanceId = isServerThread
    ? (activeThread?.session?.providerInstanceId ?? activeThreadModelSelection?.instanceId)
    : undefined;
  const serverOwnsNative =
    serverInstanceId &&
    (activeThread?.session?.provider === "axiom" ||
      serverInstanceId === "axiom" ||
      settings.providerInstances?.[serverInstanceId]?.driver === "axiom" ||
      providerStatuses.some(
        (status) => status.instanceId === serverInstanceId && status.driver === "axiom",
      ));
  const nativeInstanceId =
    (serverOwnsNative ? serverInstanceId : undefined) ??
    composerDraft.nativeInstanceId ??
    (requestedProvider?.driver === "axiom" ||
    configuredDriver === "axiom" ||
    requestedInstanceId === "axiom" ||
    activeThread?.session?.provider === "axiom"
      ? requestedInstanceId
      : selectedProvider === "axiom"
        ? selectedInstanceId
        : undefined);
  const contentScope =
    nativeInstanceId && nativeInstanceId === selectedInstanceId && selectedProvider === "axiom"
      ? astreaContentScope(requestedProvider)
      : undefined;
  const nativeDraft = useAstreaDraft(
    composerDraftTarget,
    environmentId,
    activeThreadId,
    nativeInstanceId,
    contentScope,
  );
  const draftLocked = unresolvedProvider || nativeDraft.status !== "ready";
  const blockedComposerAttachments =
    blockedComposerFiles || optimizingImageCount > 0 || draftLocked;

  const handleProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      const entry = providerInstanceEntries.find(
        (candidate) => candidate.instanceId === instanceId,
      );
      if (
        (nativeInstanceId || entry?.driverKind === "axiom") &&
        instanceId !== (nativeInstanceId ?? selectedInstanceId) &&
        (isServerThread ||
          hasComposerPayload(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          ) ||
          optimizingImageCount > 0 ||
          hasBoundAstreaDraft(composerDraftTarget) ||
          nativeDraft.status === "loading")
      ) {
        toastManager.add({
          type: "error",
          title: uiText(
            "Start a new chat to switch AstreaAI accounts or providers.",
            undefined,
            undefined,
            uiLocale,
          ),
        });
        return;
      }
      const currentOptions = composerModelOptions?.[instanceId];
      const nextOptions = entry
        ? getModelOptionsForModelChange({
            provider: entry.driverKind,
            model,
            models: entry.snapshot.models,
            modelOptions: currentOptions,
          })
        : currentOptions;
      onProviderModelSelect(
        instanceId,
        model,
        nextOptions !== currentOptions ? nextOptions : undefined,
      );
    },
    [
      composerModelOptions,
      onProviderModelSelect,
      providerInstanceEntries,
      nativeInstanceId,
      selectedInstanceId,
      isServerThread,
      composerDraftTarget,
      optimizingImageCount,
      nativeDraft.status,
      uiLocale,
    ],
  );

  // Resolve the active instance's snapshot by `instanceId` so a custom
  // instance gets its own slash commands, skills, and model list — not
  // the first snapshot for the same driver kind.
  const selectedProviderEntry = useMemo(
    () => providerInstanceEntries.find((entry) => entry.instanceId === selectedInstanceId),
    [providerInstanceEntries, selectedInstanceId],
  );
  const selectedProviderStatus = useMemo(
    () => selectedProviderEntry?.snapshot ?? null,
    [selectedProviderEntry],
  );
  const pluginAccount =
    Boolean(selectedProviderStatus?.pluginDriver) ||
    isPluginProviderAccount(settings.providerInstances?.[selectedInstanceId]?.config);
  const unavailableSelection =
    selectedProviderStatus?.availability === "unavailable" ||
    (pluginAccount &&
      (!selectedProviderStatus?.pluginDriver ||
        !selectedProviderStatus.enabled ||
        !selectedProviderStatus.installed ||
        !selectedProviderStatus.models.some((model) => model.slug === selectedModel)));
  const providerIssue = unavailableSelection
    ? uiText(
        "This provider or model is unavailable. Your selection is saved.",
        undefined,
        undefined,
        uiLocale,
      )
    : pluginAccount && (composerFiles.length > 0 || composerImages.length > 0)
      ? uiText(
          "This provider accepts text only. Remove attachments before sending.",
          undefined,
          undefined,
          uiLocale,
        )
      : null;
  // Priority belongs to the effective picker account, not the last saved
  // session. Reset on a switch so returning to an account cannot revive a
  // hidden urgency setting; queue snapshots keep their already captured value.
  const deliveryChoiceKey = JSON.stringify([
    environmentId,
    isServerThread ? activeThreadId : draftId,
    selectedProvider,
    selectedInstanceId,
  ]);
  const deliveryPriorityAvailable =
    selectedProvider === "claudeAgent" &&
    selectedProviderStatus?.driver === "claudeAgent" &&
    selectedProviderStatus.runtimeCapabilities?.deliveryPriority === true;
  const [deliveryChoice, setDeliveryChoice] = useState<{
    key: string;
    priority: ProviderDeliveryPriority | undefined;
  }>({ key: deliveryChoiceKey, priority: undefined });
  if (deliveryChoice.key !== deliveryChoiceKey) {
    setDeliveryChoice({ key: deliveryChoiceKey, priority: undefined });
  }
  const deliveryPriority =
    deliveryPriorityAvailable && deliveryChoice.key === deliveryChoiceKey
      ? deliveryChoice.priority
      : undefined;

  const composerTabCollapsed = useUiStateStore((state) => state.composerTabCollapsed);
  const setComposerTabCollapsed = useUiStateStore((state) => state.setComposerTabCollapsed);
  // Provider-owned controls stay discoverable while their actions are blocked.
  // Eligibility still binds dispatch to the exact account and session above.
  const showAxiomComposerTools = selectedProvider === "axiom";
  const axiomInspectorKey = JSON.stringify([
    environmentId,
    activeThreadId,
    selectedInstanceId,
    selectedModel,
    activeThread?.session?.subagentRuntimeId,
  ]);
  const [axiomInspectorState, setAxiomInspectorState] = useState({
    key: axiomInspectorKey,
    open: false,
  });
  const axiomInspectorOpen =
    axiomInspectorState.key === axiomInspectorKey && axiomInspectorState.open;
  const [axiomMcpState, setAxiomMcpState] = useState({ key: axiomInspectorKey, open: false });
  const axiomMcpOpen = axiomMcpState.key === axiomInspectorKey && axiomMcpState.open;
  const providerActions = deliveryPriorityAvailable ? (
    <ClaudeDeliveryPriorityPicker
      value={deliveryPriority}
      onChange={(priority) => setDeliveryChoice({ key: deliveryChoiceKey, priority })}
      disabled={isSendBusy || isConnecting || environmentUnavailable !== null}
    />
  ) : null;
  const selectedAccountRateLimits = shouldSurfaceProviderAccountRateLimits(selectedProviderStatus)
    ? (selectedProviderStatus?.accountRateLimits ?? null)
    : null;
  const { requestProviderModelsRefresh, persistentCheck } = useCodexModelRefresh({
    environmentId,
    connected: environmentUnavailable === null,
    entries: providerInstanceEntries,
    selectedInstanceId,
    selected: selectedProviderEntry,
    model: selectedModel,
  });
  const selectedProviderModels = useMemo<ReadonlyArray<ServerProvider["models"][number]>>(
    () => selectedProviderEntry?.models ?? [],
    [selectedProviderEntry],
  );
  const traitModels = useMemo(
    () =>
      getComposerTraitModels({
        provider: selectedProvider,
        source: selectedProviderStatus?.codexModelCatalogSource,
        models: selectedProviderModels,
        model: selectedModel,
        modelOptions: selectedComposerModelOptions,
      }),
    [
      selectedProvider,
      selectedProviderStatus?.codexModelCatalogSource,
      selectedProviderModels,
      selectedModel,
      selectedComposerModelOptions,
    ],
  );
  // Open state is bound to the exact pane/account identity. A route or picker
  // change closes the editor in the same render, before any user event can
  // reach a different target; an effect would leave one transient open frame.
  // Imported opaque ids may contain delimiters. A tuple must remain injective
  // so a different chat/account cannot inherit another editor's unsaved input.
  const concurrencyEditorKey = buildSubagentConcurrencyEditorKey({
    environmentId,
    threadId: activeThreadId,
    instanceId: selectedInstanceId,
    draftId,
    isServerThread,
  });
  const [concurrencyEditorState, setConcurrencyEditorState] = useState({
    key: concurrencyEditorKey,
    open: false,
  });
  if (concurrencyEditorState.key !== concurrencyEditorKey) {
    setConcurrencyEditorState({ key: concurrencyEditorKey, open: false });
  }
  const concurrencyEditorOpen =
    concurrencyEditorState.key === concurrencyEditorKey && concurrencyEditorState.open;
  const setConcurrencyEditorOpen = (open: boolean) =>
    setConcurrencyEditorState({ key: concurrencyEditorKey, open });
  const desiredSubagentLimits = composerDraft.subagentLimits ?? activeThread?.subagentLimits;
  const concurrencyKey = subagentLimitKey(selectedProvider);
  const concurrencySupported =
    selectedProviderStatus?.runtimeCapabilities?.subagentConcurrency === true;
  const configuredLimit =
    activeThread?.session?.providerInstanceId === selectedInstanceId &&
    activeThread.session.provider === selectedProvider
      ? activeThread.session.maxConcurrentSubagents
      : undefined;
  const inheritedSubagentPolicy = inheritedInstanceSubagentPolicy(
    settings,
    selectedInstanceId,
    selectedProvider,
  );
  const concurrencyPresentation = deriveSubagentConcurrencyPresentation({
    provider: selectedProvider,
    limits: desiredSubagentLimits,
    inheritedLimit: inheritedSubagentPolicy.limit,
    inheritedSource: inheritedSubagentPolicy.source,
    configuredLimit,
  });
  const concurrencySaveScope = useRef<{
    active: boolean;
    dispose: (() => void) | null;
  } | null>(null);
  useLayoutEffect(() => {
    if (isServerThread && activeThreadId) {
      // A reload need not run cleanup. Persisted server-thread overlays have
      // no surviving ACK owner, so canonical metadata must win on fresh mount.
      // Local drafts are deliberately excluded: their unsent defaults/reset
      // are still the authoritative source for first-send bootstrap.
      useComposerDraftStore
        .getState()
        .setSubagentLimits({ environmentId, threadId: activeThreadId }, undefined);
    }
    const scope = { active: true, dispose: null as (() => void) | null };
    concurrencySaveScope.current = scope;
    return () => {
      // The preference is already durable after ACK. This pane's overlay is
      // only a projection-lag bridge, not a second source of saved metadata.
      // Releasing it also prevents a late ACK from writing after a target or
      // account switch, or retaining a subscription after pane disposal.
      scope.active = false;
      scope.dispose?.();
      if (concurrencySaveScope.current === scope) concurrencySaveScope.current = null;
    };
  }, [concurrencyEditorKey, environmentId, activeThreadId, isServerThread]);
  useEffect(() => {
    // Restored/promoted draft metadata can already match the durable read
    // model without an in-flight save in this component. Retire that redundant
    // overlay as well; an explicit empty reset remains distinct from absence.
    if (
      isServerThread &&
      composerDraft.subagentLimits !== undefined &&
      subagentLimitsEqual(composerDraft.subagentLimits, activeThread?.subagentLimits)
    ) {
      useComposerDraftStore.getState().setSubagentLimits(composerDraftTarget, undefined);
    }
  }, [
    activeThread?.subagentLimits,
    composerDraft.subagentLimits,
    composerDraftTarget,
    isServerThread,
  ]);
  const saveSubagentLimit = async (value: number | undefined) => {
    // Saving bounded intent does not attest support or change a native owner.
    // Keep the exact driver/ACK scope even when runtime support is unconfirmed.
    if (!concurrencyKey) throw new Error("Unsupported provider");
    const store = useComposerDraftStore.getState();
    if (isServerThread && activeThreadId) {
      const scope = concurrencySaveScope.current;
      if (!scope?.active) throw new Error("Chat no longer active");
      const readCanonical = () =>
        useStore.getState().environmentStateById[environmentId]?.threadShellById[activeThreadId]
          ?.subagentLimits;
      const readCanonicalSequence = () =>
        useStore.getState().environmentStateById[environmentId]?.subagentPolicySequenceByThreadId?.[
          activeThreadId
        ];
      const current =
        store.getComposerDraft(composerDraftTarget)?.subagentLimits ?? readCanonical();
      const next = withSubagentLimit(current, selectedProvider, value);
      await saveAcknowledgedPolicyOverlay({
        scope,
        isCurrent: () => concurrencySaveScope.current === scope,
        requested: next,
        readSequence: readCanonicalSequence,
        readCanonical,
        readOverlay: () => store.getComposerDraft(composerDraftTarget)?.subagentLimits,
        writeOverlay: (value) => store.setSubagentLimits(composerDraftTarget, value),
        equal: subagentLimitsEqual,
        subscribe: (notify) => useStore.subscribe(notify),
        dispatch: () =>
          requireEnvironmentConnection(environmentId).client.orchestration.dispatchCommand({
            type: "thread.meta.update",
            commandId: newCommandId(),
            threadId: activeThreadId,
            subagentLimits: next,
          }),
      });
      return;
    }
    const current =
      store.getComposerDraft(composerDraftTarget)?.subagentLimits ?? activeThread?.subagentLimits;
    const next = withSubagentLimit(current, selectedProvider, value);
    store.setSubagentLimits(composerDraftTarget, next);
  };
  const concurrencyMenuItem = concurrencyKey ? (
    <MenuItem
      inset
      title={
        !concurrencySupported
          ? uiText(
              "Runtime support is unconfirmed. You can save a subagent limit; chats continue with the current provider policy if it cannot be applied.",
              undefined,
              undefined,
              uiLocale,
            )
          : undefined
      }
      onClick={() => setConcurrencyEditorOpen(true)}
    >
      {uiText("Subagent limit…", undefined, undefined, uiLocale)}
      {concurrencyPresentation?.pending ? uiText(" (pending)", undefined, undefined, uiLocale) : ""}
    </MenuItem>
  ) : null;

  const contextEditorKey = buildCodexContextWindowEditorKey({
    environmentId,
    threadId: activeThreadId,
    draftId,
    instanceId: selectedInstanceId,
    model: selectedModel,
    isServerThread,
  });
  // The direct compaction entry edits only the percentage. Both panels
  // share the same account, chat and model ownership checks.
  type ContextPanel = "window" | "compaction";
  const [contextEditorState, setContextEditorState] = useState<{
    key: string;
    panel: ContextPanel | null;
  }>({ key: contextEditorKey, panel: null });
  const contextEditorOwnerRef = useRef({ key: contextEditorKey });
  if (contextEditorOwnerRef.current.key !== contextEditorKey)
    contextEditorOwnerRef.current = { key: contextEditorKey };
  const contextEditorOwner = contextEditorOwnerRef.current;
  if (contextEditorState.key !== contextEditorKey)
    setContextEditorState({ key: contextEditorKey, panel: null });
  const contextPanel =
    contextEditorState.key === contextEditorKey ? contextEditorState.panel : null;
  const setContextPanel = (panel: ContextPanel | null) => {
    // Identity, not just the tuple string, also fences an away-and-back late save.
    if (contextEditorOwnerRef.current !== contextEditorOwner) return;
    setContextEditorState({ key: contextEditorKey, panel });
  };
  // Null is a deliberate inherited reset and must never fall through to older canonical numeric intent.
  const desiredContextOverride =
    composerDraft.codexContextWindowOverride !== undefined
      ? composerDraft.codexContextWindowOverride
      : activeThread?.codexContextWindowOverride;
  const desiredPostTurnPercent =
    composerDraft.codexPostTurnPercent !== undefined
      ? composerDraft.codexPostTurnPercent
      : activeThread?.codexPostTurnPercent;
  const contextSupported =
    selectedProvider === "codex" &&
    selectedProviderStatus?.runtimeCapabilities?.codexContextWindow === true &&
    selectedProviderStatus.runtimeCapabilities.codexContextCompaction === true;
  const composerProviderState = useMemo(
    () =>
      getComposerProviderState({
        provider: selectedProvider,
        model: selectedModel,
        models: traitModels,
        prompt,
        modelOptions: selectedComposerModelOptions,
      }),
    [prompt, selectedComposerModelOptions, selectedModel, selectedProvider, traitModels],
  );

  const inheritedContext = inheritedCodexContextWindowOverride(
    settings,
    selectedInstanceId,
    selectedProvider,
  );
  const postTurn =
    selectedProvider === "codex"
      ? codexPostTurnPreference(settings, selectedInstanceId, {
          model: selectedModel,
          options: composerProviderState.modelOptionsForDispatch,
          chatPercent: desiredPostTurnPercent,
          supported:
            selectedProviderStatus?.enabled === true &&
            selectedProviderStatus.driver === "codex" &&
            selectedProviderStatus.instanceId === selectedInstanceId &&
            selectedProviderStatus.runtimeCapabilities?.codexPostTurnCompaction === true,
        })
      : undefined;
  const contextPresentation =
    selectedProvider === "codex"
      ? deriveCodexContextWindowPresentation({
          requested: desiredContextOverride,
          inherited: inheritedContext,
          postTurn,
          requestedAutoCompactTokenLimit: requestedCodexAutoCompactTokenLimit(
            settings,
            selectedInstanceId,
            selectedProvider,
          ),
          configured:
            activeThread?.session?.providerInstanceId === selectedInstanceId &&
            activeThread.session.provider === "codex"
              ? activeThread.session.codexContextWindowOverride
              : undefined,
          configuredAutoCompactTokenLimit:
            activeThread?.session?.providerInstanceId === selectedInstanceId &&
            activeThread.session.provider === "codex"
              ? activeThread.session.codexAutoCompactTokenLimit
              : undefined,
          canApplyWhenIdle:
            contextSupported &&
            selectedProviderStatus?.enabled === true &&
            selectedProviderStatus.driver === "codex" &&
            selectedProviderStatus.instanceId === selectedInstanceId,
        })
      : null;
  const saveContextOverride = useCodexContextWindowOverride({
    key: contextEditorKey,
    environmentId,
    threadId: activeThreadId,
    target: composerDraftTarget,
    isServerThread,
    supported: contextSupported,
  });
  const canEditCompaction =
    postTurn !== undefined &&
    (normalizeModelSlug(selectedModel, selectedProvider) === "gpt-6.3-astra" ||
      desiredPostTurnPercent != null);
  const contextMenuItem =
    selectedProvider === "codex" ? (
      <>
        <MenuItem
          inset
          disabled={
            !contextSupported &&
            desiredContextOverride == null &&
            desiredPostTurnPercent == null &&
            contextPresentation?.configured == null &&
            contextPresentation?.requested == null
          }
          onClick={() => setContextPanel("window")}
        >
          {uiText("Context window…", undefined, undefined, uiLocale)}
        </MenuItem>
        {canEditCompaction ? (
          <MenuItem inset onClick={() => setContextPanel("compaction")}>
            {uiText("Compaction limit…", undefined, undefined, uiLocale)}
          </MenuItem>
        ) : null}
      </>
    ) : null;

  const selectedPromptEffort = composerProviderState.promptEffort;
  const selectedModelOptionsForDispatch = composerProviderState.modelOptionsForDispatch;
  // Ambiance composer surface: tint the frame ring with the current weather
  // state color, which AmbianceLayer sends through composerRing. Ultrathink's
  // rainbow frame intentionally wins when both want the frame.
  const ambianceComposerRing = useSettings(
    (appSettings) => appSettings.ambianceEnabled && appSettings.ambianceSurfaceComposer,
  );
  const selectedModelSelection = useMemo<ModelSelection>(
    () => createModelSelection(selectedInstanceId, selectedModel, selectedModelOptionsForDispatch),
    [selectedInstanceId, selectedModel, selectedModelOptionsForDispatch],
  );
  const selectedModelForPicker = selectedModel;
  // Instance-keyed option list so the picker can show each configured
  // instance (built-in + custom) as a first-class sidebar entry. The
  // options are server-reported models plus that exact instance's
  // configured custom models; selected slugs are not injected into lists.
  const modelOptionsByInstance = useMemo<
    ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>
  >(() => {
    const out = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>();
    for (const entry of providerInstanceEntries) {
      out.set(entry.instanceId, getAppModelOptionsForInstance(settings, entry));
    }
    return out;
  }, [providerInstanceEntries, settings]);
  const selectedModelForPickerWithCustomFallback = useMemo(() => {
    const currentOptions = modelOptionsByInstance.get(selectedInstanceId) ?? [];
    return currentOptions.some((option) => option.slug === selectedModelForPicker)
      ? selectedModelForPicker
      : (normalizeModelSlug(selectedModelForPicker, selectedProvider) ?? selectedModelForPicker);
  }, [modelOptionsByInstance, selectedInstanceId, selectedModelForPicker, selectedProvider]);

  // ------------------------------------------------------------------
  // Context window
  // ------------------------------------------------------------------
  const activeContextWindow = useMemo(
    () => deriveLatestContextWindowSnapshot(activeThreadActivities ?? []),
    [activeThreadActivities],
  );
  // The live status line shows only this turn's measured speed. Without a
  // turn start there is no running interval, so no rate is shown at all.
  const activityGenerationRate = useMemo(
    () =>
      activityStartedAt
        ? deriveGenerationRate(activeThreadActivities ?? [], { since: activityStartedAt })
        : null,
    [activeThreadActivities, activityStartedAt],
  );
  // ------------------------------------------------------------------
  // Composer-local state
  // ------------------------------------------------------------------
  const [composerCursor, setComposerCursor] = useState(() =>
    collapseExpandedComposerCursor(prompt, prompt.length),
  );
  const [composerTrigger, setComposerTrigger] = useState<ComposerTrigger | null>(() =>
    detectComposerTrigger(prompt, prompt.length),
  );
  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const [composerHighlightedSearchKey, setComposerHighlightedSearchKey] = useState<string | null>(
    null,
  );
  const [isComposerFooterCompact, setIsComposerFooterCompact] = useState(false);
  const [isComposerPrimaryActionsCompact, setIsComposerPrimaryActionsCompact] = useState(false);
  const [isComposerModelPickerOpen, setIsComposerModelPickerOpen] = useState(false);
  // A different account or chat retires the open dialog on the very
  // first render. Returning to the old selection never reopens it.
  const usageScope = useMemo(
    () => ({ environmentId, activeThreadId, selectedInstanceId }),
    [environmentId, activeThreadId, selectedInstanceId],
  );
  const [openUsageScope, setOpenUsageScope] = useState<typeof usageScope | null>(null);
  const [isComposerControlsMenuOpen, setIsComposerControlsMenuOpen] = useState(false);
  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const [composerFocusRequestRevision, setComposerFocusRequestRevision] = useState(0);
  const [postSubmitInterruptGuardActive, setPostSubmitInterruptGuardActive] = useState(false);
  // Touch capability, not viewport width: foldables and tablets can be wider
  // than any phone breakpoint while still typing through an on-screen keyboard.
  const isOnScreenKeyboardDevice = useHasOnScreenKeyboard();
  const isComposerCollapsedMobile = isOnScreenKeyboardDevice && !isComposerFocused;
  const [dictationBrowserCapability] = useState(readDictationBrowserCapability);
  const dictationStatusQuery = useQuery({
    ...dictationStatusQueryOptions(environmentId),
    enabled: dictationBrowserCapability.supported && environmentUnavailable === null,
  });

  // TEMPORARY: mobile DOM debugging — remove with lib/mobileDebugLog.ts.
  useEffect(() => {
    mobileDebugLog("composer-state", {
      isOnScreenKeyboardDevice,
      isComposerFocused,
      isComposerCollapsedMobile,
      ...domSnapshot(),
    });
  }, [isComposerCollapsedMobile, isComposerFocused, isOnScreenKeyboardDevice]);

  // ------------------------------------------------------------------
  // Refs
  // ------------------------------------------------------------------
  const composerEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const composerFormHeightRef = useRef(0);
  const composerSelectLockRef = useRef(false);
  const composerMenuOpenRef = useRef(false);
  const composerMenuItemsRef = useRef<ComposerCommandItem[]>([]);
  const activeComposerMenuItemRef = useRef<ComposerCommandItem | null>(null);
  const composerBlurFrameRef = useRef<number | null>(null);
  const mobileComposerExpandReleaseFrameRef = useRef<number | null>(null);
  const mobileComposerExpandInFlightRef = useRef(false);
  const composerFileInputRef = useRef<HTMLInputElement>(null);
  const [composerFilesListRef] = useAutoAnimate<HTMLDivElement>(COMPOSER_LIST_ANIMATION);
  const [composerImagesListRef] = useAutoAnimate<HTMLDivElement>(COMPOSER_LIST_ANIMATION);
  // A Send/queue action issued while dictation is active must cross exactly
  // one finalization boundary. Keeping the single-flight here prevents a
  // double click from dispatching the same final transcript twice while the
  // microphone session is still committing its last audio buffer.
  const pendingDictationComposerActionRef = useRef<Promise<void> | null>(null);
  const postSubmitInterruptGuardArmedRef = useRef(false);
  const postSubmitInterruptGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ------------------------------------------------------------------
  // Derived: composer send state
  // ------------------------------------------------------------------
  const composerSendState = useMemo(
    () =>
      deriveComposerSendState({
        prompt,
        imageCount: composerImages.length,
        fileCount: composerFiles.length,
      }),
    [composerImages.length, composerFiles.length, prompt],
  );
  const postSubmitInterruptGuardTarget =
    routeKind === "draft"
      ? `draft:${draftId ?? "none"}`
      : `thread:${routeThreadRef.environmentId}:${routeThreadRef.threadId}`;
  const armPostSubmitInterruptGuard = useCallback(() => {
    if (phase !== "running" || !composerSendState.hasSendableContent) return;
    if (postSubmitInterruptGuardTimerRef.current !== null) {
      clearTimeout(postSubmitInterruptGuardTimerRef.current);
      postSubmitInterruptGuardTimerRef.current = null;
    }
    postSubmitInterruptGuardArmedRef.current = true;
    setPostSubmitInterruptGuardActive(true);
  }, [composerSendState.hasSendableContent, phase]);
  const settlePostSubmitInterruptGuard = useCallback(() => {
    if (!postSubmitInterruptGuardArmedRef.current) return;
    if (postSubmitInterruptGuardTimerRef.current !== null) {
      clearTimeout(postSubmitInterruptGuardTimerRef.current);
    }
    // Start the click-safety window after the asynchronous submit settles.
    // Mobile keeps its keyboard overlay mounted until then, so starting this
    // timer from the original click could expire before the footer replaces it.
    setPostSubmitInterruptGuardActive(true);
    postSubmitInterruptGuardTimerRef.current = setTimeout(() => {
      postSubmitInterruptGuardTimerRef.current = null;
      postSubmitInterruptGuardArmedRef.current = false;
      setPostSubmitInterruptGuardActive(false);
    }, POST_SUBMIT_INTERRUPT_GUARD_MS);
  }, []);

  useEffect(() => {
    // A guard belongs only to the stable route target that armed it. Clear it
    // when navigation selects another target (not when provider lifecycle
    // reconciliation transiently changes activeThreadId or phase),
    // and clear the timer on unmount so it cannot update a retired composer.
    if (postSubmitInterruptGuardTimerRef.current !== null) {
      clearTimeout(postSubmitInterruptGuardTimerRef.current);
      postSubmitInterruptGuardTimerRef.current = null;
    }
    postSubmitInterruptGuardArmedRef.current = false;
    setPostSubmitInterruptGuardActive(false);
    return () => {
      if (postSubmitInterruptGuardTimerRef.current !== null) {
        clearTimeout(postSubmitInterruptGuardTimerRef.current);
        postSubmitInterruptGuardTimerRef.current = null;
      }
      postSubmitInterruptGuardArmedRef.current = false;
    };
  }, [postSubmitInterruptGuardTarget]);
  const selectedProviderDisplayName =
    selectedProviderEntry?.displayName ||
    selectedProviderStatus?.displayName?.trim() ||
    String(selectedProviderStatus?.instanceId ?? selectedProvider);
  const composerPendingStatusLabel = isSendBusy
    ? uiText("Submitting prompt...", undefined, undefined, uiLocale)
    : isConnecting
      ? uiText("Starting {value0}...", { value0: selectedProviderDisplayName }, undefined, uiLocale)
      : null;

  // ------------------------------------------------------------------
  // Derived: composer trigger / menu
  // ------------------------------------------------------------------
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const skillsInput = useMemo<ProviderSkillsInput | null>(
    () =>
      selectedProvider !== "codex"
        ? null
        : isServerThread && activeThreadId
          ? {
              instanceId: selectedInstanceId,
              context: { kind: "thread", threadId: activeThreadId },
            }
          : skillsProjectId
            ? {
                instanceId: selectedInstanceId,
                context: { kind: "project", projectId: skillsProjectId },
              }
            : null,
    [selectedProvider, selectedInstanceId, isServerThread, activeThreadId, skillsProjectId],
  );
  const skillsScopeRevision =
    selectedProvider === "codex"
      ? providerSkillsScopeRevision({
          cwd: gitCwd,
          instanceId: selectedInstanceId,
          settings,
          snapshot: selectedProviderStatus,
        })
      : "";
  const discoveredSkills = useProviderSkills(
    environmentId,
    skillsInput,
    composerTriggerKind === "skill" && selectedProvider === "codex",
    skillsScopeRevision,
  );
  const selectedProviderSkills =
    selectedProvider === "codex" ? discoveredSkills.skills : (selectedProviderStatus?.skills ?? []);
  // The placeholder advertises `$` only where skills can actually be inserted.
  const composerSkillsSupported =
    selectedProvider === "codex" || (selectedProviderStatus?.skills?.length ?? 0) > 0;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectionStatus = useWsConnectionStatus();
  const savedConnectionState = useSavedEnvironmentRuntimeStore(
    (state) => state.byId[environmentId]?.connectionState,
  );
  const commandsConnected =
    environmentId === primaryEnvironmentId
      ? connectionStatus.phase === "connected"
      : savedConnectionState === "connected";
  const commandsRuntimeId = activeThread?.session?.subagentRuntimeId;
  // A saved preference or a historical tool row cannot establish which tools
  // this live provider owns. Only the subscription can make the control visible.
  const { session: computerUse, holdStop } = useComputerUseSession(
    environmentId,
    commandsConnected &&
      !environmentUnavailable &&
      !isConnecting &&
      isServerThread &&
      activeThreadId &&
      activeThread?.id === activeThreadId &&
      activeThread.environmentId === environmentId &&
      activeThread.session?.provider === "codex" &&
      activeThread.session.providerInstanceId === selectedInstanceId &&
      commandsRuntimeId
      ? { threadId: activeThreadId, instanceId: selectedInstanceId, runtimeId: commandsRuntimeId }
      : null,
  );
  // Reuse the existing two-button footer, including queue editing and
  // pending questions. A report cannot grant a new right to interrupt.
  const pinComputerStop = phase === "running" && holdStop;
  const pinnedStopAvailable = backgroundStopAvailable || pinComputerStop;
  const commandsInput = useMemo<ProviderCommandsInput | null>(
    () =>
      (selectedProvider === "claudeAgent" || selectedProvider === "axiom") &&
      isServerThread &&
      activeThreadId &&
      commandsRuntimeId &&
      activeThread?.session?.providerInstanceId === selectedInstanceId
        ? { threadId: activeThreadId, instanceId: selectedInstanceId, runtimeId: commandsRuntimeId }
        : null,
    [
      selectedProvider,
      isServerThread,
      activeThreadId,
      commandsRuntimeId,
      activeThread?.session?.providerInstanceId,
      selectedInstanceId,
    ],
  );
  const commandsScopeRevision =
    selectedProvider === "claudeAgent"
      ? providerSkillsScopeRevision({
          cwd: gitCwd,
          instanceId: selectedInstanceId,
          settings,
          snapshot: selectedProviderStatus,
        })
      : "";
  const discoveredCommands = useProviderCommands(
    environmentId,
    commandsInput,
    composerTriggerKind === "slash-command" &&
      (selectedProvider === "claudeAgent" || selectedProvider === "axiom"),
    commandsScopeRevision,
    commandsConnected,
  );
  const quotaDriver = selectedQuotaDriver({
    instanceId: selectedInstanceId,
    configuredDriver: settings.providerInstances?.[selectedInstanceId]?.driver,
    snapshot: selectedProviderStatus,
    session: activeThread?.session ?? null,
  });
  const quotaContext: ProviderQuotaContext | undefined =
    quotaDriver === "claudeAgent"
      ? {
          environmentId,
          selectedModel,
          ...claudeChatQuotaScope({
            instanceId: selectedInstanceId,
            threadId: isServerThread ? activeThreadId : null,
            session: activeThread?.session,
          }),
          scopeRevision: providerSkillsScopeRevision({
            cwd: gitCwd,
            instanceId: selectedInstanceId,
            settings,
            snapshot: selectedProviderStatus,
          }),
          connected: commandsConnected,
        }
      : undefined;
  const selectedProviderCommands =
    selectedProvider === "claudeAgent" || selectedProvider === "axiom"
      ? discoveredCommands.commands
      : (selectedProviderStatus?.slashCommands ?? []);

  const composerMenuItems = useMemo<ComposerCommandItem[]>(() => {
    if (!composerTrigger) return [];
    if (composerTrigger.kind === "slash-command") {
      const builtInSlashCommandItems = [
        {
          id: "slash:model",
          type: "slash-command",
          command: "model",
          label: uiText("/model", undefined, undefined, uiLocale),
          description: uiText("Switch the model for this chat", undefined, undefined, uiLocale),
        },
        ...(selectedProvider === "codex" ||
        selectedProvider === "opencode" ||
        selectedProvider === "axiom"
          ? [
              {
                id: "slash:compact",
                type: "slash-command" as const,
                command: "compact" as const,
                label: uiText("/compact", undefined, undefined, uiLocale),
                description: uiText(
                  "Compact conversation context (between turns)",
                  undefined,
                  undefined,
                  uiLocale,
                ),
              },
            ]
          : []),
        ...(selectedProvider === "gemini"
          ? [
              {
                id: "slash:usage",
                type: "slash-command" as const,
                command: "usage" as const,
                label: uiText("/usage", undefined, undefined, uiLocale),
                description: uiText(
                  "View context usage and account limits",
                  undefined,
                  undefined,
                  uiLocale,
                ),
              },
            ]
          : []),
        ...(goalControlsSupported
          ? [
              {
                id: "slash:goal",
                type: "slash-command" as const,
                command: "goal" as const,
                label: uiText("/goal", undefined, undefined, uiLocale),
                description: uiText(
                  "View or update the Codex goal",
                  undefined,
                  undefined,
                  uiLocale,
                ),
              },
            ]
          : []),
      ] satisfies ReadonlyArray<Extract<ComposerCommandItem, { type: "slash-command" }>>;
      const providerSlashCommandItems = selectedProviderCommands
        .filter(
          (command) =>
            !(
              (selectedProvider === "codex" ||
                selectedProvider === "opencode" ||
                selectedProvider === "axiom") &&
              command.name.toLowerCase() === "compact"
            ),
        )
        .map((command) => ({
          id: `provider-slash-command:${selectedProvider}:${command.name}`,
          type: "provider-slash-command" as const,
          provider: selectedProvider,
          command,
          label: `/${command.name}`,
          description:
            selectedProvider === "gemini" && command.name === "compact"
              ? uiText(
                  "Compact conversation context (between turns)",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : (command.description ??
                command.input?.hint ??
                uiText("Run provider command", undefined, undefined, uiLocale)),
        }));
      const query = composerTrigger.query.trim().toLowerCase();
      const slashCommandItems = [...builtInSlashCommandItems, ...providerSlashCommandItems];
      if (!query) {
        return slashCommandItems;
      }
      return searchSlashCommandItems(slashCommandItems, query);
    }
    if (composerTrigger.kind === "skill") {
      return searchProviderSkills(selectedProviderSkills, composerTrigger.query).map((skill) => ({
        id: `skill:${selectedProvider}:${skill.name}`,
        type: "skill" as const,
        provider: selectedProvider,
        skill,
        label: formatProviderSkillDisplayName(skill),
        description:
          skill.shortDescription ??
          skill.description ??
          (skill.scope
            ? uiText("{value0} skill", { value0: skill.scope }, undefined, uiLocale)
            : uiText("Run provider skill", undefined, undefined, uiLocale)),
      }));
    }
    return [];
  }, [
    composerTrigger,
    goalControlsSupported,
    selectedProvider,
    selectedProviderStatus,
    selectedProviderCommands,
    selectedProviderSkills,
    uiLocale,
  ]);

  const composerMenuOpen = Boolean(composerTrigger);
  const composerMenuSearchKey = composerTrigger
    ? `${composerTrigger.kind}:${composerTrigger.query.trim().toLowerCase()}`
    : null;
  const activeComposerMenuItem = useMemo(() => {
    const activeItemId = resolveComposerMenuActiveItemId({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
    });
    return composerMenuItems.find((item) => item.id === activeItemId) ?? null;
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuSearchKey,
  ]);

  composerMenuOpenRef.current = composerMenuOpen;
  composerMenuItemsRef.current = composerMenuItems;
  activeComposerMenuItemRef.current = activeComposerMenuItem;

  const nonPersistedComposerImageIdSet = useMemo(
    () => new Set(nonPersistedComposerImageIds),
    [nonPersistedComposerImageIds],
  );

  const isComposerApprovalState = activePendingApproval !== null;
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const showComposerDictation =
    dictationBrowserCapability.supported &&
    dictationStatusQuery.data?.configured === true &&
    !isComposerApprovalState &&
    pendingUserInputs.length === 0;
  const isComposerDictationUnavailable =
    draftLocked || isSendBusy || isConnecting || environmentUnavailable !== null;
  const isComposerDictationEnabled = showComposerDictation && !isComposerDictationUnavailable;
  const hasComposerHeader = isComposerApprovalState || pendingUserInputs.length > 0;
  const showCollapsedMobilePromptRow =
    isComposerCollapsedMobile && !isComposerApprovalState && pendingUserInputs.length === 0;

  const composerFooterHasWideActions =
    activePendingProgress !== null || activePlan !== null || activeSubagents.length > 0;
  // Runtime checklists now live in the compact composer progress popover.
  // The retained side-panel control is intentionally limited to authored plan
  // documents so a task update can never reopen the old Tasks panel.
  const showPlanSidebarToggle = sidebarProposedPlan !== null;
  const taskPopoverKey = JSON.stringify([environmentId, activeThreadId]);
  const [taskPopoverState, setTaskPopoverState] = useState({ key: taskPopoverKey, open: false });
  const taskPopoverOpen = taskPopoverState.key === taskPopoverKey && taskPopoverState.open;
  const setTaskPopoverOpen = (open: boolean) => setTaskPopoverState({ key: taskPopoverKey, open });
  const composerFooterActionLayoutKey = useMemo(() => {
    if (activePendingProgress) {
      return `pending:${pinnedStopAvailable}:${activePendingProgress.questionIndex}:${activePendingProgress.isLastQuestion}:${activePendingIsResponding}:dictation:${showComposerDictation}`;
    }
    if (
      phase === "running" ||
      recoveryStopAvailable ||
      connectingStopAvailable ||
      pinnedStopAvailable
    ) {
      return `running:${phase}:${recoveryStopAvailable}:${connectingStopAvailable}:${pinnedStopAvailable}:${composerSendState.hasSendableContent}:${postSubmitInterruptGuardActive}:dictation:${showComposerDictation}`;
    }
    return `idle:${composerSendState.hasSendableContent}:${isSendBusy}:${isConnecting}:dictation:${showComposerDictation}`;
  }, [
    activePendingIsResponding,
    activePendingProgress,
    composerSendState.hasSendableContent,
    isConnecting,
    isSendBusy,
    phase,
    recoveryStopAvailable,
    connectingStopAvailable,
    pinnedStopAvailable,
    postSubmitInterruptGuardActive,
    prompt,
    showComposerDictation,
  ]);

  const isComposerMenuLoading = composerTriggerKind === "skill" && discoveredSkills.loading;
  const composerMenuEmptyState = useMemo(() => {
    if (composerTriggerKind === "skill") {
      if (selectedProvider === "codex" && skillsInput === null)
        return uiText(
          "Skills are available once this chat's workspace has been created.",
          undefined,
          undefined,
          uiLocale,
        );
      if (selectedProvider === "codex" && discoveredSkills.status === "unavailable")
        return uiText(
          "Skills unavailable. Close and reopen the picker to retry.",
          undefined,
          undefined,
          uiLocale,
        );
      if (selectedProvider === "codex" && discoveredSkills.status === "disabled")
        return uiText(
          "Enable and sign in to this Codex account to discover skills.",
          undefined,
          undefined,
          uiLocale,
        );
      return uiText(
        "No skills found. Try / to browse provider commands.",
        undefined,
        undefined,
        uiLocale,
      );
    }
    return uiText("No matching command.", undefined, undefined, uiLocale);
  }, [composerTriggerKind, selectedProvider, discoveredSkills.status, skillsInput, uiLocale]);

  // ------------------------------------------------------------------
  // Provider traits UI
  // ------------------------------------------------------------------
  const setPromptFromTraits = useCallback(
    (nextPrompt: string) => {
      if (nextPrompt === promptRef.current) {
        scheduleComposerFocus();
        return;
      }
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
      scheduleComposerFocus();
    },
    [composerDraftTarget, promptRef, scheduleComposerFocus, setComposerDraftPrompt],
  );

  const providerTraitsInput = {
    provider: selectedProvider,
    providerInstanceId: selectedInstanceId,
    ...(routeKind === "server" ? { threadRef: routeThreadRef } : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: selectedModel,
    models: traitModels,
    modelOptions: selectedComposerModelOptions,
    prompt,
    onPromptChange: setPromptFromTraits,
  };
  const providerTraitsMenuContent = uiPresentation.renderProviderTraitsMenuContent({
    ...providerTraitsInput,
    section: "model",
    persistentCheck,
  });
  const providerDaybreakMenuContent = uiPresentation.renderProviderTraitsMenuContent({
    ...providerTraitsInput,
    section: "daybreak",
  });
  // Use exactly the same visible, instance-scoped models and continuation
  // constraints as the full picker. A model name cannot opt another driver in.
  const celestialModels = useMemo(() => {
    if (
      !(
        (settings.celestialMode && selectedProvider === "codex") ||
        (settings.geminiCelestialMode && selectedProvider === "gemini") ||
        (settings.grokEventHorizon && selectedProvider === "grok") ||
        (settings.claudePaperSun && selectedProvider === "claudeAgent")
      ) ||
      selectedProviderEntry?.driverKind !== selectedProvider ||
      !selectedProviderEntry.enabled ||
      !selectedProviderEntry.isAvailable ||
      selectedProviderEntry.status !== "ready" ||
      pluginAccount ||
      (lockedProvider &&
        lockedContinuationGroupKey &&
        selectedProviderEntry.continuationGroupKey !== lockedContinuationGroupKey)
    )
      return null;
    const models = modelOptionsByInstance.get(selectedInstanceId) ?? [];
    const slug = selectedModelForPickerWithCustomFallback;
    switch (selectedProvider) {
      case "grok":
        return grokEventHorizonCatalog(models, slug);
      case "gemini":
        return geminiCelestialCatalog(models, slug);
      case "claudeAgent":
        return claudePaperSunCatalog(models, slug);
      case "codex":
        return celestialCatalog(models, slug);
      default:
        return null;
    }
  }, [
    settings.celestialMode,
    settings.geminiCelestialMode,
    settings.grokEventHorizon,
    settings.claudePaperSun,
    selectedProvider,
    selectedProviderEntry,
    pluginAccount,
    lockedProvider,
    lockedContinuationGroupKey,
    modelOptionsByInstance,
    selectedInstanceId,
    selectedModelForPickerWithCustomFallback,
  ]);
  const { thinkingLevel, celestial } = useComposerTraitControls(
    providerTraitsInput,
    celestialModels !== null,
  );
  const celestialPicker =
    celestial && celestialModels ? { ...celestial, ...celestialModels } : null;
  const pendingPrimaryAction = useMemo(
    () =>
      activePendingProgress
        ? {
            questionIndex: activePendingProgress.questionIndex,
            isLastQuestion: activePendingProgress.isLastQuestion,
            canAdvance: activePendingProgress.canAdvance,
            isResponding: activePendingIsResponding,
            isComplete: Boolean(activePendingResolvedAnswers),
          }
        : null,
    [activePendingIsResponding, activePendingProgress, activePendingResolvedAnswers],
  );
  // On touch devices keep the footer toolbar visible even when focused so the
  // model, thinking level, attach button, and primary action stay in stable
  // positions and never overlay the editor text or scrollbar.
  // ------------------------------------------------------------------
  // Prompt helpers
  // ------------------------------------------------------------------
  const setPrompt = useCallback(
    (nextPrompt: string) => {
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    },
    [composerDraftTarget, setComposerDraftPrompt],
  );

  const removeComposerImageFromDraft = useCallback(
    (imageId: string) => {
      removeComposerDraftImage(composerDraftTarget, imageId);
    },
    [composerDraftTarget, removeComposerDraftImage],
  );

  // ------------------------------------------------------------------
  // Sync refs back to parent
  // ------------------------------------------------------------------
  useEffect(() => {
    promptRef.current = prompt;
    setComposerCursor((existing) => clampCollapsedComposerCursor(prompt, existing));
  }, [prompt, promptRef]);

  useEffect(() => {
    composerImagesRef.current = composerImages;
  }, [composerImages, composerImagesRef]);

  // ------------------------------------------------------------------
  // Composer menu highlight sync
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!composerMenuOpen) {
      setComposerHighlightedItemId(null);
      setComposerHighlightedSearchKey(null);
      return;
    }
    const nextActiveItemId = resolveComposerMenuActiveItemId({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
    });
    setComposerHighlightedItemId((existing) =>
      existing === nextActiveItemId ? existing : nextActiveItemId,
    );
    setComposerHighlightedSearchKey((existing) =>
      existing === composerMenuSearchKey ? existing : composerMenuSearchKey,
    );
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuOpen,
    composerMenuSearchKey,
  ]);

  const lastSyncedPendingInputRef = useRef<{
    requestId: string | null;
    questionId: string | null;
  } | null>(null);

  useEffect(() => {
    const nextCustomAnswer = activePendingProgress?.customAnswer;
    if (typeof nextCustomAnswer !== "string") {
      lastSyncedPendingInputRef.current = null;
      return;
    }

    const nextRequestId = activePendingUserInput?.requestId ?? null;
    const nextQuestionId = activePendingProgress?.activeQuestion?.id ?? null;
    const questionChanged =
      lastSyncedPendingInputRef.current?.requestId !== nextRequestId ||
      lastSyncedPendingInputRef.current?.questionId !== nextQuestionId;
    const textChangedExternally = promptRef.current !== nextCustomAnswer;

    lastSyncedPendingInputRef.current = {
      requestId: nextRequestId,
      questionId: nextQuestionId,
    };

    if (!questionChanged && !textChangedExternally) {
      return;
    }

    promptRef.current = nextCustomAnswer;
    const nextCursor = collapseExpandedComposerCursor(nextCustomAnswer, nextCustomAnswer.length);
    setComposerCursor(nextCursor);
    setComposerTrigger(
      detectComposerTrigger(
        nextCustomAnswer,
        expandCollapsedComposerCursor(nextCustomAnswer, nextCursor),
      ),
    );
    setComposerHighlightedItemId(null);
  }, [
    activePendingProgress?.customAnswer,
    activePendingProgress?.activeQuestion?.id,
    activePendingUserInput?.requestId,
    promptRef,
  ]);

  // ------------------------------------------------------------------
  // Reset compositor state on thread/draft change
  // ------------------------------------------------------------------
  useEffect(() => {
    setComposerHighlightedItemId(null);
    setComposerCursor(collapseExpandedComposerCursor(promptRef.current, promptRef.current.length));
    setComposerTrigger(detectComposerTrigger(promptRef.current, promptRef.current.length));
  }, [draftId, activeThreadId, promptRef]);

  // ------------------------------------------------------------------
  // Footer compact layout observation
  // ------------------------------------------------------------------
  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureComposerFormWidth = () => composerForm.clientWidth;
    const measureFooterCompactness = () => {
      const composerFormWidth = measureComposerFormWidth();
      const footerCompact = shouldUseCompactComposerFooter(composerFormWidth, {
        hasWideActions: composerFooterHasWideActions,
      });
      const primaryActionsCompact =
        footerCompact &&
        shouldUseCompactComposerPrimaryActions(composerFormWidth, {
          hasWideActions: composerFooterHasWideActions,
        });
      return {
        primaryActionsCompact,
        footerCompact,
      };
    };

    composerFormHeightRef.current = composerForm.getBoundingClientRect().height;
    const initialCompactness = measureFooterCompactness();
    setIsComposerPrimaryActionsCompact(initialCompactness.primaryActionsCompact);
    setIsComposerFooterCompact(initialCompactness.footerCompact);
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver((entries) => {
      const [entry] = entries;
      if (!entry) return;
      const nextCompactness = measureFooterCompactness();
      setIsComposerPrimaryActionsCompact((previous) =>
        previous === nextCompactness.primaryActionsCompact
          ? previous
          : nextCompactness.primaryActionsCompact,
      );
      setIsComposerFooterCompact((previous) =>
        previous === nextCompactness.footerCompact ? previous : nextCompactness.footerCompact,
      );
      const nextHeight = entry.contentRect.height;
      const previousHeight = composerFormHeightRef.current;
      composerFormHeightRef.current = nextHeight;
      if (previousHeight > 0 && Math.abs(nextHeight - previousHeight) < 0.5) return;
      if (!shouldAutoScrollRef.current) return;
      scheduleStickToBottom();
    });

    observer.observe(composerForm);
    return () => {
      observer.disconnect();
    };
  }, [
    activeThreadId,
    composerFooterActionLayoutKey,
    composerFooterHasWideActions,
    scheduleStickToBottom,
    shouldAutoScrollRef,
  ]);

  // ------------------------------------------------------------------
  // Image persist effect
  // ------------------------------------------------------------------
  useEffect(() => {
    if (nativeInstanceId || unresolvedProvider) return;
    let cancelled = false;
    void (async () => {
      if (composerImages.length === 0) {
        clearComposerDraftPersistedAttachments(composerDraftTarget);
        return;
      }
      const getPersistedAttachmentsForThread = () =>
        getComposerDraft(composerDraftTarget)?.persistedAttachments ?? [];
      try {
        const currentPersistedAttachments = getPersistedAttachmentsForThread();
        // Such a batch cannot fit in localStorage. Keep existing saved items
        // and mark the rest volatile through the normal verification path,
        // without allocating hundreds of MiB of base64 just to hit quota.
        if (needsImageStreaming(composerImages.filter((image) => !image.persistedAttachmentId))) {
          if (!cancelled)
            syncComposerDraftPersistedAttachments(composerDraftTarget, currentPersistedAttachments);
          return;
        }
        const existingPersistedById = new Map(
          currentPersistedAttachments.map((attachment) => [attachment.id, attachment]),
        );
        const stagedAttachmentById = new Map<string, PersistedComposerImageAttachment>();
        await Promise.all(
          composerImages.map(async (image) => {
            if (image.persistedAttachmentId) {
              return;
            }
            try {
              const dataUrl = await readFileAsDataUrl(image.file);
              stagedAttachmentById.set(image.id, {
                id: image.id,
                name: image.name,
                mimeType: image.mimeType,
                sizeBytes: image.sizeBytes,
                dataUrl,
              });
            } catch {
              const existingPersisted = existingPersistedById.get(image.id);
              if (existingPersisted) {
                stagedAttachmentById.set(image.id, existingPersisted);
              }
            }
          }),
        );
        const serialized = Array.from(stagedAttachmentById.values());
        if (cancelled) return;
        syncComposerDraftPersistedAttachments(composerDraftTarget, serialized);
      } catch {
        const currentImageIds = new Set(composerImages.map((image) => image.id));
        const fallbackPersistedAttachments = getPersistedAttachmentsForThread();
        const fallbackPersistedIds = fallbackPersistedAttachments
          .map((attachment) => attachment.id)
          .filter((id) => currentImageIds.has(id));
        const fallbackPersistedIdSet = new Set(fallbackPersistedIds);
        const fallbackAttachments = fallbackPersistedAttachments.filter((attachment) =>
          fallbackPersistedIdSet.has(attachment.id),
        );
        if (cancelled) return;
        syncComposerDraftPersistedAttachments(composerDraftTarget, fallbackAttachments);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    composerDraftTarget,
    clearComposerDraftPersistedAttachments,
    nativeInstanceId,
    unresolvedProvider,
    composerImages,
    getComposerDraft,
    syncComposerDraftPersistedAttachments,
  ]);

  // ------------------------------------------------------------------
  // Callbacks: prompt change
  // ------------------------------------------------------------------
  const onPromptChange = useCallback(
    (
      nextPrompt: string,
      nextCursor: number,
      expandedCursor: number,
      cursorAdjacentToMention: boolean,
    ) => {
      if (activePendingProgress?.activeQuestion && pendingUserInputs.length > 0) {
        setComposerCursor(nextCursor);
        setComposerTrigger(
          cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
        );
        onChangeActivePendingUserInputCustomAnswer(
          activePendingProgress.activeQuestion.id,
          nextPrompt,
          nextCursor,
          expandedCursor,
          cursorAdjacentToMention,
        );
        return;
      }
      promptRef.current = nextPrompt;
      setPrompt(nextPrompt);
      setComposerCursor(nextCursor);
      setComposerTrigger(
        cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
      );
    },
    [
      activePendingProgress?.activeQuestion,
      pendingUserInputs.length,
      onChangeActivePendingUserInputCustomAnswer,
      promptRef,
      setPrompt,
    ],
  );

  // ------------------------------------------------------------------
  // Callbacks: prompt replacement / menu
  // ------------------------------------------------------------------
  const applyPromptReplacement = useCallback(
    (
      rangeStart: number,
      rangeEnd: number,
      replacement: string,
      options?: { expectedText?: string; focusEditorAfterReplace?: boolean },
    ): boolean => {
      const currentText = promptRef.current;
      const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
      const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
      if (
        options?.expectedText !== undefined &&
        currentText.slice(safeStart, safeEnd) !== options.expectedText
      ) {
        return false;
      }
      const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
      const nextCursor = collapseExpandedComposerCursor(next.text, next.cursor);
      const nextExpandedCursor = expandCollapsedComposerCursor(next.text, nextCursor);
      promptRef.current = next.text;
      const activePendingQuestion = activePendingProgress?.activeQuestion;
      if (activePendingQuestion && activePendingUserInput) {
        onChangeActivePendingUserInputCustomAnswer(
          activePendingQuestion.id,
          next.text,
          nextCursor,
          nextExpandedCursor,
          false,
        );
      } else {
        setPrompt(next.text);
      }
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(next.text, nextExpandedCursor));
      if (options?.focusEditorAfterReplace !== false) {
        window.requestAnimationFrame(() => {
          composerEditorRef.current?.focusAt(nextCursor);
        });
      }
      return true;
    },
    [
      activePendingProgress?.activeQuestion,
      activePendingUserInput,
      onChangeActivePendingUserInputCustomAnswer,
      promptRef,
      setPrompt,
    ],
  );

  const readComposerSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
  } => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    return {
      value: promptRef.current,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(promptRef.current, composerCursor),
    };
  }, [composerCursor, promptRef]);

  const composerDictationSessionKey = JSON.stringify([
    environmentId,
    routeKind,
    draftId ?? routeThreadRef.threadId,
  ]);
  const createComposerDictationClientSecret = useCallback(
    (model: DictationTranscriptionModel) =>
      requireEnvironmentConnection(environmentId).client.dictation.createClientSecret({ model }),
    [environmentId],
  );
  const replaceComposerDictationRange = useCallback(
    (replacement: {
      readonly start: number;
      readonly end: number;
      readonly replacement: string;
      readonly expectedText: string;
    }) =>
      applyPromptReplacement(replacement.start, replacement.end, replacement.replacement, {
        expectedText: replacement.expectedText,
        focusEditorAfterReplace: false,
      }),
    [applyPromptReplacement],
  );
  const reportComposerDictationError = useCallback((message: string) => {
    toastManager.add({ type: "error", title: message });
  }, []);
  const composerDictation = useComposerDictation({
    enabled: isComposerDictationEnabled,
    sessionKey: composerDictationSessionKey,
    createClientSecret: createComposerDictationClientSecret,
    readComposerSnapshot,
    replaceComposerRange: replaceComposerDictationRange,
    onError: reportComposerDictationError,
  });
  const finishComposerDictation = composerDictation.finish;
  const composerEditorDisabled =
    draftLocked ||
    isSendBusy ||
    isConnecting ||
    composerDictation.isEditingLocked ||
    isComposerApprovalState ||
    (environmentUnavailable !== null && activePendingProgress === null);
  // Dictation owns its own connecting/recording/finalizing state. Reusing its
  // transcript edit lock as the send button's busy state incorrectly rendered
  // a "Sending" spinner before Cafe had dispatched any message.
  const isComposerPrimaryActionBusy = isSendBusy || blockedComposerAttachments;
  const previousComposerEditorDisabledRef = useRef(composerEditorDisabled);

  const resolveActiveComposerTrigger = useCallback((): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    return {
      snapshot,
      trigger: detectComposerTrigger(snapshot.value, snapshot.expandedCursor),
    };
  }, [readComposerSnapshot]);

  const onSelectComposerItem = useCallback(
    (item: ComposerCommandItem) => {
      if (composerSelectLockRef.current) return;
      composerSelectLockRef.current = true;
      window.requestAnimationFrame(() => {
        composerSelectLockRef.current = false;
      });
      const { snapshot, trigger } = resolveActiveComposerTrigger();
      if (!trigger) return;
      if (item.type === "slash-command") {
        if (item.command === "usage" && selectedProvider === "gemini") {
          // Keep the native report out of the transcript. This reuses the
          // same scoped, visible-only quota subscription as the session rail.
          if (
            applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
              expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
              focusEditorAfterReplace: false,
            })
          ) {
            setComposerHighlightedItemId(null);
            setOpenUsageScope(usageScope);
          }
          return;
        }
        if (item.command === "model") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            focusEditorAfterReplace: false,
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            setIsComposerModelPickerOpen(true);
          }
          return;
        }
        if (item.command === "compact") {
          const applied = applyPromptReplacement(
            trigger.rangeStart,
            trigger.rangeEnd,
            "/compact ",
            {
              expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            },
          );
          if (applied) {
            if (selectedProvider === "axiom") {
              useComposerDraftStore
                .getState()
                .setAxiomCommand(composerDraftTarget, { name: "compact" }, selectedInstanceId);
            }
            setComposerHighlightedItemId(null);
          }
          return;
        }
        if (item.command === "goal") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            focusEditorAfterReplace: false,
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            onOpenGoalDialog();
          }
          return;
        }
        return;
      }
      if (item.type === "provider-slash-command") {
        const replacement = `/${item.command.name} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          if (selectedProvider === "axiom") {
            useComposerDraftStore
              .getState()
              .setAxiomCommand(
                composerDraftTarget,
                { name: item.command.name },
                selectedInstanceId,
              );
          }
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "skill") {
        const replacement = `$${item.skill.name} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
    },
    [
      applyPromptReplacement,
      onOpenGoalDialog,
      resolveActiveComposerTrigger,
      composerDraftTarget,
      selectedProvider,
      selectedInstanceId,
      usageScope,
    ],
  );

  const onComposerMenuItemHighlighted = useCallback(
    (itemId: string | null) => {
      setComposerHighlightedItemId(itemId);
      setComposerHighlightedSearchKey(composerMenuSearchKey);
    },
    [composerMenuSearchKey],
  );

  const nudgeComposerMenuHighlight = useCallback(
    (key: "ArrowDown" | "ArrowUp") => {
      if (composerMenuItems.length === 0) return;
      const highlightedIndex = composerMenuItems.findIndex(
        (item) => item.id === composerHighlightedItemId,
      );
      const normalizedIndex =
        highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
      const offset = key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
      const nextItem = composerMenuItems[nextIndex];
      setComposerHighlightedItemId(nextItem?.id ?? null);
    },
    [composerHighlightedItemId, composerMenuItems],
  );

  const requestComposerEditorFocus = useCallback(() => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    setIsComposerFocused(true);
    setComposerFocusRequestRevision((revision) => revision + 1);
  }, []);

  // On mobile, sending dismisses the on-screen keyboard; refocusing the editor
  // afterwards would pop it right back open while the prompt is processed.
  // Blur and collapse instead so the keyboard stays closed until the user taps
  // the composer again.
  const dismissMobileComposerKeyboard = useCallback(() => {
    const activeElement = document.activeElement;
    if (
      activeElement instanceof HTMLElement &&
      composerSurfaceRef.current?.contains(activeElement)
    ) {
      activeElement.blur();
    }
    // Commit the collapsed state before any deferred focus work can run. This
    // mirrors the synchronous expansion path and prevents a cleared mobile
    // draft from repainting the keyboard overlay after its submit settles.
    flushSync(() => {
      setIsComposerFocused(false);
    });
    mobileDebugLog("dismiss-keyboard", domSnapshot());
  }, []);

  // Detect the on-screen keyboard being dismissed without a blur (e.g. the
  // Android back button): the visual viewport grows back to its full height
  // while the editor still has focus. Collapse the composer when that happens
  // so the header/footer come back without requiring a tap outside the box.
  useEffect(() => {
    if (!isOnScreenKeyboardDevice || !isComposerFocused) return;
    const visualViewport = window.visualViewport;
    if (!visualViewport) return;
    // Baseline is captured on focus, before the keyboard animates in. Track
    // the max seen so fold/rotation changes mid-session update it.
    let baselineHeight = Math.max(visualViewport.height, window.innerHeight);
    let sawKeyboardOpen = false;
    const handleViewportResize = () => {
      baselineHeight = Math.max(baselineHeight, visualViewport.height, window.innerHeight);
      const keyboardInset = baselineHeight - visualViewport.height;
      if (keyboardInset > 120) {
        if (!sawKeyboardOpen) {
          sawKeyboardOpen = true;
          mobileDebugLog("keyboard-open-detected", { keyboardInset, ...domSnapshot() });
        }
        return;
      }
      if (sawKeyboardOpen && keyboardInset < 60) {
        mobileDebugLog("keyboard-close-detected", { keyboardInset, ...domSnapshot() });
        dismissMobileComposerKeyboard();
      }
    };
    visualViewport.addEventListener("resize", handleViewportResize);
    return () => {
      visualViewport.removeEventListener("resize", handleViewportResize);
    };
  }, [dismissMobileComposerKeyboard, isComposerFocused, isOnScreenKeyboardDevice]);

  const runComposerActionAfterDictation = useCallback(
    (action: () => void | Promise<void>) => {
      if (pendingDictationComposerActionRef.current) return;

      const operation = (async () => {
        let actionStarted = false;
        try {
          // `finish` resolves only after OpenAI's authoritative final transcript
          // has been applied through replaceComposerRange. Deferring `action`
          // until then means onSend/onSteer re-read the final prompt rather than
          // racing the interim text currently painted in the editor.
          if (!(await finishComposerDictation())) return;
          actionStarted = true;
          await action();
        } finally {
          // A failed/cancelled finalization never reaches runSubmitComposer's
          // own finally block. Settle any click guard here so a failed
          // microphone handoff cannot hide Stop behind Queue indefinitely.
          if (!actionStarted) {
            settlePostSubmitInterruptGuard();
          }
        }
      })();
      pendingDictationComposerActionRef.current = operation;
      const clearOperation = () => {
        if (pendingDictationComposerActionRef.current === operation) {
          pendingDictationComposerActionRef.current = null;
        }
      };
      void operation.then(clearOperation, clearOperation);
    },
    [finishComposerDictation, settlePostSubmitInterruptGuard],
  );

  const runSubmitComposer = useCallback(
    async (event?: { preventDefault: () => void }) => {
      if (providerIssue || blockedComposerAttachments || props.queueEditing) {
        event?.preventDefault();
        return;
      }
      // A typed command submitted with the menu dismissed must also stay
      // local. Do not intercept a pending question's custom answer.
      if (
        selectedProvider === "gemini" &&
        !activePendingProgress &&
        !activePendingUserInput &&
        promptRef.current.trim().toLowerCase() === "/usage"
      ) {
        event?.preventDefault();
        applyPromptReplacement(0, promptRef.current.length, "", { focusEditorAfterReplace: false });
        setOpenUsageScope(usageScope);
        settlePostSubmitInterruptGuard();
        return;
      }
      const keepKeyboardClosed = isOnScreenKeyboardDevice;
      mobileDebugLog("submit-start", { keepKeyboardClosed, ...domSnapshot() });
      try {
        await onSend(event);
      } finally {
        mobileDebugLog("submit-settled", { keepKeyboardClosed, ...domSnapshot() });
        settlePostSubmitInterruptGuard();
        if (keepKeyboardClosed) {
          dismissMobileComposerKeyboard();
        } else {
          requestComposerEditorFocus();
        }
      }
    },
    [
      dismissMobileComposerKeyboard,
      activePendingProgress,
      activePendingUserInput,
      selectedProvider,
      usageScope,
      promptRef,
      applyPromptReplacement,
      isOnScreenKeyboardDevice,
      onSend,
      requestComposerEditorFocus,
      settlePostSubmitInterruptGuard,
      blockedComposerAttachments,
      providerIssue,
      props.queueEditing,
    ],
  );

  const submitComposer = useCallback(
    (event?: { preventDefault: () => void }) => {
      if (pendingDictationComposerActionRef.current) {
        event?.preventDefault();
        return;
      }
      if (composerDictation.isEditingLocked) {
        // Prevent the browser's native form submission immediately. The real
        // send is intentionally issued without this short-lived event only
        // after dictation finalization has committed the last transcript.
        event?.preventDefault();
        runComposerActionAfterDictation(() => runSubmitComposer());
        return;
      }
      void runSubmitComposer(event);
    },
    [composerDictation.isEditingLocked, runComposerActionAfterDictation, runSubmitComposer],
  );

  const runSteerComposer = useCallback(
    async (event?: { preventDefault: () => void }) => {
      if (providerIssue || blockedComposerAttachments || props.queueEditing) {
        event?.preventDefault();
        return;
      }
      const keepKeyboardClosed = isOnScreenKeyboardDevice;
      try {
        await onSteer(event);
      } finally {
        if (keepKeyboardClosed) {
          dismissMobileComposerKeyboard();
        } else {
          requestComposerEditorFocus();
        }
      }
    },
    [
      dismissMobileComposerKeyboard,
      isOnScreenKeyboardDevice,
      onSteer,
      requestComposerEditorFocus,
      blockedComposerAttachments,
      providerIssue,
      props.queueEditing,
    ],
  );

  const steerComposer = useCallback(
    (event?: { preventDefault: () => void }) => {
      if (pendingDictationComposerActionRef.current) {
        event?.preventDefault();
        return;
      }
      if (composerDictation.isEditingLocked) {
        event?.preventDefault();
        runComposerActionAfterDictation(() => runSteerComposer());
        return;
      }
      void runSteerComposer(event);
    },
    [composerDictation.isEditingLocked, runComposerActionAfterDictation, runSteerComposer],
  );

  useEffect(() => {
    const wasDisabled = previousComposerEditorDisabledRef.current;
    previousComposerEditorDisabledRef.current = composerEditorDisabled;
    if (!wasDisabled || composerEditorDisabled || activeThreadId === null) {
      return;
    }
    // Re-enabling after a send (busy -> idle) must not reopen the on-screen
    // keyboard on mobile.
    if (isOnScreenKeyboardDevice) {
      mobileDebugLog("editor-reenabled-skip-refocus", domSnapshot());
      return;
    }
    requestComposerEditorFocus();
  }, [
    activeThreadId,
    composerEditorDisabled,
    isOnScreenKeyboardDevice,
    requestComposerEditorFocus,
  ]);
  const expandMobileComposer = useCallback(() => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileComposerExpandReleaseFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
    }
    mobileComposerExpandInFlightRef.current = true;
    // Commit the expanded state synchronously and focus within the same tap
    // gesture. Deferring the focus to an animation frame raced the React
    // commit (the editor could still be display:hidden, so focus silently
    // failed) and mobile browsers only open the on-screen keyboard for focus
    // calls made during a user gesture.
    flushSync(() => {
      setIsComposerFocused(true);
    });
    composerEditorRef.current?.focusAtEnd();
    mobileDebugLog("expand-mobile-composer", domSnapshot());
    mobileComposerExpandReleaseFrameRef.current = window.requestAnimationFrame(() => {
      mobileComposerExpandReleaseFrameRef.current = null;
      mobileComposerExpandInFlightRef.current = false;
    });
  }, []);

  const collapseMobileComposer = useCallback(() => {
    if (!isOnScreenKeyboardDevice) return;
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    mobileComposerExpandInFlightRef.current = false;
    const activeElement = document.activeElement;
    if (
      activeElement instanceof HTMLElement &&
      composerSurfaceRef.current?.contains(activeElement)
    ) {
      activeElement.blur();
    }
    setIsComposerFocused(false);
  }, [isOnScreenKeyboardDevice]);

  const composerSurfaceSwipeRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    target: EventTarget | null;
    mode: "pending" | "vertical" | "rejected";
  } | null>(null);
  const suppressNextSurfaceSwipeClickRef = useRef(false);

  const hasScrolledDescendantInSurface = (
    target: EventTarget | null,
    surface: HTMLElement | null,
  ): boolean => {
    const editor = surface?.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    if (editor && editor.scrollTop > 0) {
      return true;
    }
    let current = target instanceof Element ? target : null;
    while (current && current !== surface) {
      if (current.scrollHeight > current.clientHeight + 1 && current.scrollTop > 0) {
        return true;
      }
      current = current.parentElement;
    }
    return false;
  };

  const handleComposerSurfaceTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      suppressNextSurfaceSwipeClickRef.current = false;
      if (!isOnScreenKeyboardDevice || event.touches.length !== 1) {
        composerSurfaceSwipeRef.current = null;
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(
          `${COMPOSER_FLOATING_LAYER_SELECTOR}, [data-cafe-swipe-ignore="true"], [role="slider"], input[type="range"]`,
        )
      ) {
        composerSurfaceSwipeRef.current = null;
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      composerSurfaceSwipeRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: Date.now(),
        target: event.target,
        mode: "pending",
      };
    },
    [isOnScreenKeyboardDevice],
  );

  const handleComposerSurfaceTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const swipe = composerSurfaceSwipeRef.current;
      if (!swipe || !isOnScreenKeyboardDevice || event.touches.length !== 1) {
        composerSurfaceSwipeRef.current = null;
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      if (swipe.mode === "rejected") return;
      if (swipe.mode === "pending") {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
        const canVerticalGesture =
          (isComposerCollapsedMobile && dy < 0) ||
          (!isComposerCollapsedMobile &&
            isComposerFocused &&
            dy > 0 &&
            !hasScrolledDescendantInSurface(swipe.target, event.currentTarget));
        if (Math.abs(dy) > Math.abs(dx) * 1.3 && canVerticalGesture) {
          swipe.mode = "vertical";
        } else {
          swipe.mode = "rejected";
        }
      }
    },
    [isComposerCollapsedMobile, isComposerFocused, isOnScreenKeyboardDevice],
  );

  const handleComposerSurfaceTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const swipe = composerSurfaceSwipeRef.current;
      composerSurfaceSwipeRef.current = null;
      if (!swipe || swipe.mode !== "vertical" || !isOnScreenKeyboardDevice) return;
      const touch = event.changedTouches.item(0);
      if (!touch) return;
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      if (Math.abs(dy) <= Math.abs(dx) * 1.3) return;
      if (isComposerCollapsedMobile && dy <= -28) {
        suppressNextSurfaceSwipeClickRef.current = true;
        triggerHaptic("tick");
        expandMobileComposer();
        return;
      }
      if (
        !isComposerCollapsedMobile &&
        isComposerFocused &&
        dy >= 32 &&
        !hasScrolledDescendantInSurface(swipe.target, event.currentTarget)
      ) {
        suppressNextSurfaceSwipeClickRef.current = true;
        triggerHaptic("tick");
        collapseMobileComposer();
      }
    },
    [
      collapseMobileComposer,
      expandMobileComposer,
      isComposerCollapsedMobile,
      isComposerFocused,
      isOnScreenKeyboardDevice,
    ],
  );

  const handleComposerSurfaceTouchCancel = useCallback(() => {
    composerSurfaceSwipeRef.current = null;
  }, []);

  // ------------------------------------------------------------------
  // Callbacks: command key
  // ------------------------------------------------------------------
  const onComposerCommandKey = (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
    event: KeyboardEvent,
  ) => {
    if (key === "Tab" && event.shiftKey) return false;
    const { trigger } = resolveActiveComposerTrigger();
    const menuIsActive = composerMenuOpenRef.current || trigger !== null;
    if (menuIsActive) {
      const currentItems = composerMenuItemsRef.current;
      const selectedItem = activeComposerMenuItemRef.current ?? currentItems[0];
      if (key === "ArrowDown" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowDown");
        return true;
      }
      if (key === "ArrowUp" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowUp");
        return true;
      }
      if ((key === "Enter" || key === "Tab") && selectedItem) {
        onSelectComposerItem(selectedItem);
        return true;
      }
    }
    if (key === "Enter" && !event.shiftKey) {
      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          composerFocused: true,
          modelPickerOpen: isComposerModelPickerOpen,
        },
      });
      if (command === "composer.steer") {
        steerComposer();
        return true;
      }
      // On touch devices a bare Enter from the on-screen keyboard inserts a
      // newline; sending is done with the send button. Modifier shortcuts
      // (e.g. Ctrl+Enter from a paired hardware keyboard) still submit.
      if (isOnScreenKeyboardDevice && !event.metaKey && !event.ctrlKey && !event.altKey) {
        return false;
      }
      if (command === "composer.submit" || (!event.metaKey && !event.ctrlKey && !event.altKey)) {
        submitComposer();
        return true;
      }
      return false;
    }
    return false;
  };

  // ------------------------------------------------------------------
  // Callbacks: images
  // ------------------------------------------------------------------
  const uploadTailRef = useRef<Promise<void>>(Promise.resolve());
  const queueFileUpload = (file: ComposerFileAttachment) => {
    if (draftLocked) return;
    const target = composerDraftTarget;
    const update = (patch: Partial<ComposerFileAttachment>) => {
      const store = useComposerDraftStore.getState();
      // Removed uploads may finish, but must never reappear in a newer draft.
      store.updateFile(target, file.id, patch);
    };
    update({ status: "uploading", error: undefined });
    uploadTailRef.current = uploadTailRef.current.then(async () => {
      if (!file.file) return;
      try {
        const current = useComposerDraftStore.getState().getComposerDraft(target);
        if (
          current?.nativeInstanceId !== nativeInstanceId ||
          current?.nativeContentScope !== contentScope ||
          (nativeInstanceId && !contentScope)
        )
          throw new Error("Upload owner changed");
        const attachment = await uploadFileAttachment({
          ...(nativeInstanceId && contentScope
            ? { nativeStorage: { instanceId: nativeInstanceId, contentScope } }
            : {}),
          environmentId: file.environmentId,
          targetThreadId: file.targetThreadId,
          file: file.file,
          // A draft can move behind a queue-edit backup while its upload is in
          // flight. Check exact file/env/thread identity across durable drafts,
          // including that backup, without letting a removed file reappear.
          shouldRetain: () =>
            Object.values(useComposerDraftStore.getState().draftsByThreadKey).some((draft) =>
              draft.files.some(
                (entry) =>
                  entry.id === file.id &&
                  entry.environmentId === file.environmentId &&
                  entry.targetThreadId === file.targetThreadId,
              ),
            ),
        });
        update({ status: "ready", attachment, file: undefined, error: undefined });
      } catch {
        update({
          status: "failed",
          error: uiText(
            "Upload failed. Retry, or remove this file before sending.",
            undefined,
            undefined,
            uiLocale,
          ),
        });
      }
    });
  };

  const commitComposerFiles = (
    files: File[],
    owner: {
      readonly target: ComposerThreadTarget;
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly provider: ProviderDriverKind;
    },
  ) => {
    const policy = getProviderAttachmentPolicy(owner.provider);
    const nextImages: ComposerImageAttachment[] = [];
    const store = useComposerDraftStore.getState();
    const currentDraft = store.getComposerDraft(owner.target);
    if (
      currentDraft?.nativeInstanceId !== nativeInstanceId ||
      currentDraft?.nativeContentScope !== contentScope
    )
      return;
    const nextFiles: ComposerFileAttachment[] = [];
    let nextAttachmentCount =
      (currentDraft?.images.length ?? 0) + (currentDraft?.files.length ?? 0);
    let totalImageBytes = (currentDraft?.images ?? []).reduce(
      (sum, image) => sum + image.sizeBytes,
      0,
    );
    let totalBytes =
      totalImageBytes + (currentDraft?.files ?? []).reduce((sum, file) => sum + file.sizeBytes, 0);
    let error: string | null = null;
    for (const file of files) {
      const isImage = isComposerImageFile(file);
      if (isImage && !policy.allowedImageMimeTypes.has(file.type.toLowerCase())) {
        error = uiText(
          "''{name}'' uses an image format not supported by this provider. Use PNG, JPEG, or WebP.",
          { name: file.name || "image" },
          undefined,
          uiLocale,
        );
        continue;
      }
      const limit = isImage ? policy.maxImageBytes : policy.maxFileBytes;
      if (file.size > limit) {
        error = uiText(
          "''{name}'' exceeds the {limit} attachment limit.",
          {
            name: file.name,
            limit: formatAttachmentSizeLimitLabel(limit, uiLocale),
          },
          undefined,
          uiLocale,
        );
        continue;
      }
      if (nextAttachmentCount >= policy.maxAttachments) {
        error = uiText(
          "You can attach up to {limit} files or images per message.",
          {
            limit: policy.maxAttachments,
          },
          undefined,
          uiLocale,
        );
        break;
      }
      if (
        isImage &&
        policy.maxTurnImageBytes < policy.maxTotalAttachmentBytes &&
        totalImageBytes + file.size > policy.maxTurnImageBytes
      ) {
        error = uiText(
          "Combined images exceed this provider's {limit} limit.",
          { limit: formatAttachmentSizeLimitLabel(policy.maxTurnImageBytes, uiLocale) },
          undefined,
          uiLocale,
        );
        continue;
      }
      if (totalBytes + file.size > policy.maxTotalAttachmentBytes) {
        error = combinedAttachmentLimitMessage(policy, uiLocale);
        continue;
      }
      totalBytes += file.size;
      if (isImage) {
        totalImageBytes += file.size;
      }
      nextAttachmentCount += 1;
      if (!isImage) {
        nextFiles.push({
          id: randomUUID(),
          environmentId: owner.environmentId,
          targetThreadId: owner.threadId,
          name: file.name || "file",
          mimeType: file.type || "application/octet-stream",
          sizeBytes: file.size,
          status: "uploading",
          file,
        });
        continue;
      }
      const previewUrl = URL.createObjectURL(file);
      nextImages.push({
        type: "image",
        id: randomUUID(),
        name: file.name || "image",
        mimeType: file.type,
        sizeBytes: file.size,
        previewUrl,
        file,
      });
    }
    if (nextImages.length === 1 && nextImages[0]) {
      store.addImage(owner.target, nextImages[0]);
    } else if (nextImages.length > 1) {
      store.addImages(owner.target, nextImages);
    }
    if (nextFiles.length > 0) {
      store.setFiles(owner.target, [
        ...(store.getComposerDraft(owner.target)?.files ?? []),
        ...nextFiles,
      ]);
      for (const file of nextFiles) queueFileUpload(file);
    }
    setThreadError(owner.threadId, error);
  };

  const addComposerFiles = (files: File[]) => {
    if (draftLocked || !activeThreadId || files.length === 0) return;
    if (isSendBusy) {
      toastManager.add({
        type: "error",
        title: uiText(
          "Wait for the current submission before adding more files.",
          undefined,
          undefined,
          uiLocale,
        ),
      });
      return;
    }
    if (pendingUserInputs.length > 0) {
      toastManager.add({
        type: "error",
        title: uiText(
          "Attach files after answering plan questions.",
          undefined,
          undefined,
          uiLocale,
        ),
      });
      return;
    }
    const owner = {
      target: composerDraftTarget,
      threadId: activeThreadId,
      environmentId,
      provider: selectedProvider,
    } as const;
    const policy = getProviderAttachmentPolicy(owner.provider);
    const targetMaxBytes = getImageOptimizeTargetBytes(owner.provider);
    const needsOptimization = files.some(
      (file) =>
        isComposerImageFile(file) &&
        policy.allowedImageMimeTypes.has(file.type.toLowerCase()) &&
        isOptimizableComposerImageFile(file, targetMaxBytes),
    );
    if (!needsOptimization) {
      commitComposerFiles(files, owner);
      return;
    }
    setOptimizingImageCount((count) => count + 1);
    void (async () => {
      try {
        const preparedFiles: File[] = [];
        for (const file of files) {
          if (
            isComposerImageFile(file) &&
            policy.allowedImageMimeTypes.has(file.type.toLowerCase()) &&
            isOptimizableComposerImageFile(file, targetMaxBytes)
          ) {
            const result = await optimizeComposerImageFile(file, {
              targetMaxBytes,
              hardMaxBytes: policy.maxImageBytes,
              allowedMimeTypes: policy.allowedImageMimeTypes,
            });
            preparedFiles.push(result.file);
          } else {
            preparedFiles.push(file);
          }
        }
        if (
          !isMountedRef.current ||
          !isSameComposerDraftTarget(latestComposerOwnerRef.current.target, owner.target) ||
          latestComposerOwnerRef.current.threadId !== owner.threadId
        ) {
          return;
        }
        commitComposerFiles(preparedFiles, owner);
      } finally {
        if (isMountedRef.current) {
          setOptimizingImageCount((count) => Math.max(0, count - 1));
        }
      }
    })();
  };

  const removeComposerImage = (imageId: string) => {
    if (isSendBusy) return;
    removeComposerImageFromDraft(imageId);
  };
  const removeComposerFile = (fileId: string) => {
    if (isSendBusy) return;
    const store = useComposerDraftStore.getState();
    store.setFiles(
      composerDraftTarget,
      (store.getComposerDraft(composerDraftTarget)?.files ?? []).filter(
        (entry) => entry.id !== fileId,
      ),
    );
  };

  // ------------------------------------------------------------------
  // Callbacks: paste and the file picker
  // ------------------------------------------------------------------
  const onComposerPaste = (event: React.ClipboardEvent<HTMLElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    addComposerFiles(files);
  };

  // Touch devices can't paste or drag-drop images, so a file picker is the
  // only practical way to attach on mobile; desktop gets the affordance too.
  const openComposerImagePicker = () => {
    composerFileInputRef.current?.click();
  };

  const onComposerFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Reset so picking the same file again after removal still fires change.
    event.target.value = "";
    if (files.length === 0) return;
    addComposerFiles(files);
    focusComposer();
  };
  const handleInterruptPrimaryAction = useCallback(() => {
    void onInterrupt();
  }, [onInterrupt]);
  const scheduleComposerCollapseCheck = useCallback(() => {
    if (!isOnScreenKeyboardDevice) {
      return;
    }
    if (mobileComposerExpandInFlightRef.current) {
      return;
    }
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
    }
    composerBlurFrameRef.current = window.requestAnimationFrame(() => {
      composerBlurFrameRef.current = null;
      if (mobileComposerExpandInFlightRef.current) {
        return;
      }
      const composerSurface = composerSurfaceRef.current;
      const activeElement = document.activeElement;
      if (activeElement instanceof Element && isInsideComposerFloatingLayer(activeElement)) {
        return;
      }
      if (
        composerSurface &&
        activeElement instanceof Node &&
        composerSurface.contains(activeElement)
      ) {
        return;
      }
      setIsComposerFocused(false);
    });
  }, [isOnScreenKeyboardDevice]);

  useEffect(() => {
    const composerBlurFrameRefForCleanup = composerBlurFrameRef;
    const mobileComposerExpandReleaseFrameRefForCleanup = mobileComposerExpandReleaseFrameRef;
    return () => {
      if (composerBlurFrameRefForCleanup.current !== null) {
        window.cancelAnimationFrame(composerBlurFrameRefForCleanup.current);
      }
      if (mobileComposerExpandReleaseFrameRefForCleanup.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRefForCleanup.current);
      }
    };
  }, []);

  // ------------------------------------------------------------------
  // Imperative handle
  // ------------------------------------------------------------------
  const [reportedCafeSecretIssue, setReportedCafeSecretIssue] =
    useState<ReportedCafeSecretIssue | null>(null);
  const cafeSecretInstanceId = activePendingProgress
    ? (activeThread?.session?.providerInstanceId ??
      activeThread?.modelSelection.instanceId ??
      selectedInstanceId)
    : selectedInstanceId;
  const cafeSecretDriver = activePendingProgress
    ? (activeThread?.session?.provider ?? selectedProvider)
    : selectedProvider;
  const cafeSecrets = useCafeSecretsComposerState({
    environmentId,
    instanceId: cafeSecretInstanceId,
    driver: cafeSecretDriver,
    prompt: activePendingProgress?.customAnswer ?? prompt,
    reported: reportedCafeSecretIssue,
  });

  // Keep the pane's handle stable while the draft changes. A drop must
  // observe the last committed provider and submission guards, even when
  // a pending question arrived between dragenter and drop.
  const attachFilesRef = useRef(addComposerFiles);
  useLayoutEffect(() => {
    attachFilesRef.current = addComposerFiles;
  });

  useImperativeHandle(
    composerRef,
    () => ({
      attachFiles: (files) => attachFilesRef.current(files),
      focusAtEnd: () => {
        composerEditorRef.current?.focusAtEnd();
      },
      focusAt: (cursor: number) => {
        composerEditorRef.current?.focusAt(cursor);
      },
      openModelPicker: () => {
        setIsComposerModelPickerOpen(true);
      },
      openModelOptions: () => {
        setIsComposerModelPickerOpen(false);
        setIsComposerControlsMenuOpen(true);
      },
      toggleModelPicker: () => {
        setIsComposerModelPickerOpen((open) => !open);
      },
      isModelPickerOpen: () => isComposerModelPickerOpen,
      reportCafeSecretIssue: (issue, reportedPrompt) => {
        setReportedCafeSecretIssue({
          issue,
          prompt: reportedPrompt,
          environmentId,
          instanceId: cafeSecretInstanceId,
          driver: cafeSecretDriver,
          api: readThreadSecretsApi(environmentId),
        });
      },
      readDebugState: () => ({
        activeThreadId,
        phase,
        selectedProvider,
        selectedInstanceId,
        selectedModelSelection,
        composerEditorDisabled,
        composerFocusRequestRevision,
        isComposerFocused,
        isOnScreenKeyboardDevice,
        isComposerCollapsedMobile,
        isSendBusy,
        isConnecting,
        editor: composerEditorRef.current?.readDebugState() ?? null,
      }),
      readSnapshot: () => {
        return readComposerSnapshot();
      },
      resetCursorState: (options?: {
        cursor?: number;
        prompt?: string;
        detectTrigger?: boolean;
      }) => {
        const promptForState = options?.prompt ?? promptRef.current;
        const cursor = clampCollapsedComposerCursor(promptForState, options?.cursor ?? 0);
        setComposerHighlightedItemId(null);
        setComposerCursor(cursor);
        setComposerTrigger(
          options?.detectTrigger
            ? detectComposerTrigger(
                promptForState,
                expandCollapsedComposerCursor(promptForState, cursor),
              )
            : null,
        );
      },
      getSendContext: () => ({
        prompt: promptRef.current,
        images: composerImagesRef.current,
        files: useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.files ?? [],
        selectedPromptEffort,
        selectedModelOptionsForDispatch,
        selectedModelSelection,
        selectedProvider,
        selectedModel,
        selectedProviderModels,
        ...(selectedProvider === "axiom"
          ? (() => {
              const currentDraft = useComposerDraftStore
                .getState()
                .getComposerDraft(composerDraftTarget);
              return {
                axiomMcpRevision:
                  currentDraft?.queueEditingItemId ||
                  currentDraft?.axiomMcpOwner === axiomInspectorKey
                    ? currentDraft?.axiomMcpRevision
                    : undefined,
                ...(currentDraft?.axiomCommand ? { axiomCommand: currentDraft.axiomCommand } : {}),
                axiomWebEnabled: currentDraft?.axiomWebEnabled === true,
              };
            })()
          : {}),
        ...(desiredSubagentLimits !== undefined ? { subagentLimits: desiredSubagentLimits } : {}),
        // Existing chats consume current durable intent on every send. Only a
        // first local bootstrap carries the unsent draft's optional override.
        // Preserve that chat metadata even if the draft switched drivers;
        // dispatch separately gates its native turn policy to Codex alone.
        ...(!isServerThread && desiredContextOverride !== undefined
          ? { codexContextWindowOverride: desiredContextOverride }
          : {}),
        ...(!isServerThread && desiredPostTurnPercent !== undefined
          ? { codexPostTurnPercent: desiredPostTurnPercent }
          : {}),
        ...(deliveryPriority !== undefined ? { deliveryPriority } : {}),
      }),
    }),
    [
      promptRef,
      composerImagesRef,
      composerDraftTarget,
      activeThreadId,
      environmentId,
      composerEditorDisabled,
      composerFocusRequestRevision,
      isComposerModelPickerOpen,
      isComposerCollapsedMobile,
      isComposerFocused,
      isConnecting,
      isOnScreenKeyboardDevice,
      isSendBusy,
      phase,
      readComposerSnapshot,
      selectedModel,
      selectedModelOptionsForDispatch,
      selectedModelSelection,
      selectedInstanceId,
      cafeSecretInstanceId,
      cafeSecretDriver,
      selectedPromptEffort,
      selectedProvider,
      selectedProviderModels,
      desiredSubagentLimits,
      desiredContextOverride,
      desiredPostTurnPercent,
      isServerThread,
      deliveryPriority,
      axiomInspectorKey,
    ],
  );

  const renderComposerDictationButton = (className?: string): ReactNode =>
    showComposerDictation ? (
      <ComposerDictationButton
        phase={composerDictation.phase}
        statusMessage={composerDictation.statusMessage}
        disabled={isComposerDictationUnavailable}
        preserveComposerFocusOnPointerDown
        {...(className ? { className } : {})}
        onToggle={composerDictation.toggle}
        onStart={composerDictation.startRecording}
        onStop={composerDictation.finish}
        onCancel={composerDictation.cancel}
      />
    ) : null;

  // Approval buttons and interaction cards can replace the entire footer.
  // Keep exactly one interrupt target reachable while the computer is held.
  const stopInStatus =
    holdStop &&
    pinnedStopAvailable &&
    (isComposerApprovalState ||
      activePendingUserInput?.interaction !== undefined ||
      (isComposerCollapsedMobile &&
        hasComposerHeader &&
        !activePendingProgress?.activeQuestion?.multiSelect));
  const compactStop =
    (phase === "running" ||
      recoveryStopAvailable ||
      connectingStopAvailable ||
      pinnedStopAvailable) &&
    (!postSubmitInterruptGuardActive || pinComputerStop) ? (
      <button
        type="button"
        data-composer-stop=""
        className="focus-ring flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white transition-[background-color,opacity,scale] duration-(--duration-fast) ease-out hover:bg-destructive active:scale-98 disabled:pointer-events-none disabled:opacity-50"
        onPointerDown={(event) => event.preventDefault()}
        onClick={handleInterruptPrimaryAction}
        disabled={
          stopInFlight ||
          ((recoveryStopAvailable || connectingStopAvailable || pinnedStopAvailable) &&
            environmentUnavailable !== null)
        }
        aria-label={
          recoveryStopAvailable
            ? uiText("Stop recovery", undefined, undefined, uiLocale)
            : connectingStopAvailable || pinnedStopAvailable
              ? uiText("Stop", undefined, undefined, uiLocale)
              : uiText("Stop generation", undefined, undefined, uiLocale)
        }
      >
        <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <rect x="2" y="2" width="8" height="8" rx="1.5" />
        </svg>
      </button>
    ) : null;
  const activityStatus = activity
    ? {
        activity,
        turnStartedAt: activityStartedAt,
        generationRate: activityGenerationRate,
        onOpenTasks: () => {
          if (sessionRailVisible) onFocusSessionRail?.();
          else setTaskPopoverOpen(true);
        },
      }
    : null;
  const hasFollowUpQueue = followUpQueueItems.length > 0 || steeringFollowUpItems.length > 0;
  return (
    <form
      ref={composerFormRef}
      onSubmit={submitComposer}
      className="@container/composer mx-auto flow-root w-full min-w-0 max-w-208"
      data-chat-composer-form="true"
    >
      {selectedProvider === "gemini" && openUsageScope === usageScope ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setOpenUsageScope(null);
          }}
        >
          <DialogPopup className="max-w-sm">
            <DialogHeader>
              <DialogTitle>{uiText("Usage", undefined, undefined, uiLocale)}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <ContextWindowDetails
                usage={activeContextWindow}
                rateLimits={selectedAccountRateLimits}
                quotaStatus={accountQuotaStatus(selectedProviderStatus)}
                selectedModel={selectedModel}
                geminiQuotaTarget={
                  commandsConnected
                    ? geminiQuotaTarget(environmentId, selectedProviderStatus)
                    : undefined
                }
              />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      ) : null}
      {nativeDraft.status === "legacy" && activeThreadId && contentScope ? (
        <div className="mb-2 max-h-[40dvh] space-y-2 overflow-y-auto rounded-lg border border-border bg-background p-3 text-xs">
          <p>
            {uiText(
              "Move this chat’s local history to AstreaAI on the host device before sending new messages.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
          {environmentId === primaryEnvironmentId ? (
            <AstreaMigrationReview
              key={JSON.stringify([activeThreadId, selectedInstanceId, contentScope])}
              environmentId={environmentId}
              target={{ threadId: activeThreadId, instanceId: selectedInstanceId, contentScope }}
              enabled={
                environmentUnavailable === null &&
                !isConnecting &&
                phase !== "running" &&
                !isSendBusy
              }
              onMigrated={nativeDraft.retry}
            />
          ) : null}
        </div>
      ) : null}
      {nativeDraft.status === "conflict" ? (
        <div role="alert" className="mb-2 space-y-2 text-xs text-muted-foreground">
          <p>
            {uiText(
              "This draft changed on another device. Copy your edits before loading the latest version.",
              undefined,
              undefined,
              uiLocale,
            )}
          </p>
          <button type="button" className="underline" onClick={nativeDraft.retry}>
            {uiText("Discard my edits and load the latest draft", undefined, undefined, uiLocale)}
          </button>
        </div>
      ) : null}
      {nativeDraft.status === "failed" || nativeDraft.status === "locked" || unresolvedProvider ? (
        <div
          role="alert"
          className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
        >
          <span className="min-w-0 flex-1">
            {nativeDraft.status === "failed"
              ? uiText(
                  "AstreaAI could not sync this draft. Keep this page open and retry.",
                  undefined,
                  undefined,
                  uiLocale,
                )
              : nativeInstanceId
                ? uiText(
                    "Sign in and update AstreaAI to enable encrypted chat storage.",
                    undefined,
                    undefined,
                    uiLocale,
                  )
                : uiText(
                    "Select an available provider to continue.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
          </span>
          {nativeDraft.status === "failed" ? (
            <button type="button" className="underline" onClick={nativeDraft.retry}>
              {uiText("Retry", undefined, undefined, uiLocale)}
            </button>
          ) : null}
        </div>
      ) : null}
      <input
        ref={composerFileInputRef}
        type="file"
        multiple
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={onComposerFileInputChange}
      />
      <div
        ref={ambianceComposerRing ? composerRingFrameRef : undefined}
        className={cn(
          "group relative isolate rounded-2xl p-px transition-[color,background-color,border-color] duration-(--duration-slow) motion-reduce:transition-none",
          showAxiomComposerTools
            ? "mt-9 pointer-coarse:mt-12"
            : stopInStatus
              ? "mt-7"
              : activity
                ? "mt-6"
                : computerUse && "has-[>[data-chat-composer-status]>[data-computer-use]]:mt-6",
          composerProviderState.composerFrameClassName ??
            (ambianceComposerRing ? "cafe-ambiance-composer-frame" : undefined),
        )}
      >
        {activity || showAxiomComposerTools || computerUse ? (
          <div
            data-chat-composer-status=""
            data-chat-composer-tab={showAxiomComposerTools ? "true" : undefined}
            className={cn(
              "absolute left-0 bottom-full -z-10 -mb-1 flex items-end justify-end gap-2",
              showAxiomComposerTools ? "right-6" : "right-1",
            )}
          >
            {computerUse ? (
              <ComputerUseControl
                key={computerUse.key}
                session={computerUse}
                activity={activityStatus}
                stopInFlight={stopInFlight}
                running={phase === "running" || backgroundStopAvailable}
                focusComposer={focusComposer}
              />
            ) : activityStatus ? (
              <div className="min-w-0 flex-1 overflow-hidden pb-1">
                <ComposerActivityStatus {...activityStatus} />
              </div>
            ) : null}
            {stopInStatus ? <div className="shrink-0 pb-1">{compactStop}</div> : null}
            {showAxiomComposerTools ? (
              <ComposerTab
                label={uiText("Composer tools", undefined, undefined, uiLocale)}
                expandLabel={uiText("Expand composer tools", undefined, undefined, uiLocale)}
                minimizeLabel={uiText("Minimize composer tools", undefined, undefined, uiLocale)}
                collapsed={composerTabCollapsed}
                active={axiomInspectorOpen || axiomMcpOpen}
                onCollapsedChange={setComposerTabCollapsed}
              >
                <AxiomSecurityControl
                  key={axiomInspectorKey}
                  environmentId={environmentId}
                  nativeStorage={!!contentScope && nativeDraft.status !== "legacy"}
                  migrationTarget={
                    isServerThread &&
                    activeThreadId &&
                    contentScope &&
                    environmentId === primaryEnvironmentId &&
                    nativeDraft.status !== "legacy"
                      ? { instanceId: selectedInstanceId, threadId: activeThreadId, contentScope }
                      : undefined
                  }
                  onOpenChange={(open) => setAxiomInspectorState({ key: axiomInspectorKey, open })}
                  connected={environmentUnavailable === null && !isConnecting}
                  idle={phase !== "running" && !isSendBusy}
                  input={
                    isServerThread &&
                    activeThreadId &&
                    activeThread?.session?.provider === "axiom" &&
                    activeThread.session.providerInstanceId === selectedInstanceId &&
                    activeThread.session.subagentRuntimeId &&
                    activeThread.modelSelection.model === selectedModel
                      ? {
                          instanceId: selectedInstanceId,
                          threadId: activeThreadId,
                          runtimeId: activeThread.session.subagentRuntimeId,
                          modelId: selectedModel,
                        }
                      : null
                  }
                />
                <AxiomMcpControl
                  key={`${axiomInspectorKey}:mcp`}
                  environmentId={environmentId}
                  connected={environmentUnavailable === null && !isConnecting}
                  idle={phase !== "running" && !isSendBusy}
                  onOpenChange={(open) => setAxiomMcpState({ key: axiomInspectorKey, open })}
                  onRevision={(revision) =>
                    useComposerDraftStore
                      .getState()
                      .setAxiomMcpRevision(
                        composerDraftTarget,
                        revision,
                        selectedInstanceId,
                        axiomInspectorKey,
                      )
                  }
                  input={
                    isServerThread &&
                    activeThreadId &&
                    activeThread?.session?.provider === "axiom" &&
                    activeThread.session.providerInstanceId === selectedInstanceId &&
                    activeThread.session.subagentRuntimeId &&
                    activeThread.modelSelection.model === selectedModel
                      ? {
                          instanceId: selectedInstanceId,
                          threadId: activeThreadId,
                          runtimeId: activeThread.session.subagentRuntimeId,
                          modelId: selectedModel,
                        }
                      : null
                  }
                />
              </ComposerTab>
            ) : null}
          </div>
        ) : null}
        <FollowUpQueueShelf
          attached
          items={followUpQueueItems}
          steeringItems={steeringFollowUpItems}
          paused={followUpQueuePaused}
          actionLabel={followUpQueueActionLabel}
          actionTitle={followUpQueueActionTitle}
          onToggleExpanded={onToggleFollowUpQueueItem}
          onAction={onActivateFollowUpQueueItem}
          onRemove={onRemoveFollowUpQueueItem}
          onEdit={props.onEditFollowUpQueueItem}
          onResume={onResumeFollowUpQueue}
          onClear={onClearFollowUpQueue}
          onExpandImage={onExpandImage}
        />
        <div
          ref={composerSurfaceRef}
          data-chat-composer-mobile-collapsed={isComposerCollapsedMobile ? "true" : "false"}
          data-chat-composer-keyboard-open={
            isOnScreenKeyboardDevice && isComposerFocused ? "true" : "false"
          }
          className={cn(
            "rounded-[calc(var(--radius-2xl)-1px)] border border-border bg-card transition-colors duration-(--duration-slow) has-focus-visible:border-ring/45",
            hasFollowUpQueue && "rounded-t-none",
            environmentUnavailable ? "opacity-75" : null,
            composerProviderState.composerSurfaceClassName,
          )}
          onClick={(event) => {
            // Taps on the collapsed surface's padding/edges should expand the
            // composer just like tapping the prompt preview; without this a tap
            // that misses the preview button does nothing (or worse, leaves a
            // half-expanded state with no keyboard).
            if (!isComposerCollapsedMobile) return;
            if (
              event.target instanceof Element &&
              event.target.closest(
                '[data-chat-composer-collapsed-controls="true"], button, [role="button"], a, input, textarea, [contenteditable="true"]',
              )
            ) {
              return;
            }
            mobileDebugLog("surface-edge-tap-expand", domSnapshot());
            expandMobileComposer();
          }}
          onFocusCapture={(event) => {
            const activeElement = event.target;
            // While collapsed, only focus landing on the editor itself may
            // expand the composer. Buttons (preview row, toolbar controls) can
            // receive raw focus from a tap before their click fires; expanding
            // on that focus re-renders the surface mid-gesture, swallows the
            // click, and leaves an expanded composer with no keyboard. Those
            // controls expand via their own click handlers instead.
            if (
              isComposerCollapsedMobile &&
              !(
                activeElement instanceof HTMLElement &&
                activeElement.closest('[data-testid="composer-editor"]')
              )
            ) {
              mobileDebugLog("collapsed-focus-ignored", {
                target:
                  activeElement instanceof HTMLElement
                    ? (activeElement.getAttribute("aria-label") ?? activeElement.tagName)
                    : "<unknown>",
              });
              return;
            }
            if (composerBlurFrameRef.current !== null) {
              window.cancelAnimationFrame(composerBlurFrameRef.current);
              composerBlurFrameRef.current = null;
            }
            setIsComposerFocused(true);
          }}
          onBlurCapture={() => {
            scheduleComposerCollapseCheck();
          }}
          onTouchStart={handleComposerSurfaceTouchStart}
          onTouchMove={handleComposerSurfaceTouchMove}
          onTouchEnd={handleComposerSurfaceTouchEnd}
          onTouchCancel={handleComposerSurfaceTouchCancel}
          onClickCapture={(event) => {
            if (suppressNextSurfaceSwipeClickRef.current) {
              suppressNextSurfaceSwipeClickRef.current = false;
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <CornerSparkles />
          <VisualLayers target="composer" />
          {!isComposerCollapsedMobile &&
            (activePendingApproval ? (
              <div
                key={`approval:${activePendingApproval.requestId}`}
                className={COMPOSER_PANEL_CLASS_NAME}
              >
                <ComposerPendingApprovalPanel
                  approval={activePendingApproval}
                  pendingCount={pendingApprovals.length}
                />
              </div>
            ) : pendingUserInputs.length > 0 ? (
              <div
                key={`user-input:${pendingUserInputs[0]?.requestId ?? ""}`}
                className={COMPOSER_PANEL_CLASS_NAME}
              >
                <ComposerPendingUserInputPanel
                  pendingUserInputs={pendingUserInputs}
                  isResponding={activePendingIsResponding}
                  answers={activePendingDraftAnswers}
                  questionIndex={activePendingQuestionIndex}
                  onToggleOption={onSelectActivePendingUserInputOption}
                  onAdvance={onAdvanceActivePendingUserInput}
                  onPrevious={onPreviousActivePendingUserInputQuestion}
                  onSkipQuestion={onSkipActivePendingUserInputQuestion}
                  onDismiss={onDismissActivePendingUserInput}
                  autoResolutionSnoozed={activePendingAutoResolutionSnoozed}
                  onSnoozeAutoResolution={onSnoozeActivePendingUserInput}
                  {...(onRespondToInteraction ? { onRespondToInteraction } : {})}
                  {...(onResolveInteractionUrl ? { onResolveInteractionUrl } : {})}
                />
              </div>
            ) : null)}

          {isComposerCollapsedMobile && activePendingApproval ? (
            <div
              key={`approval:${activePendingApproval.requestId}`}
              className={COMPOSER_PANEL_CLASS_NAME}
              data-chat-composer-collapsed-controls="true"
            >
              <ComposerPendingApprovalPanel
                approval={activePendingApproval}
                pendingCount={pendingApprovals.length}
              />
              <div className="flex flex-wrap items-center justify-end gap-2 px-3 pb-3 sm:px-4">
                <ComposerPendingApprovalActions
                  requestId={activePendingApproval.requestId}
                  defaultToNo={activePendingApproval.defaultToNo === true}
                  suppressAlwaysAllowRule={activePendingApproval.suppressAlwaysAllowRule === true}
                  networkApproval={activePendingApproval.networkApproval !== undefined}
                  isResponding={respondingRequestIds.includes(activePendingApproval.requestId)}
                  onRespondToApproval={onRespondToApproval}
                />
              </div>
            </div>
          ) : isComposerCollapsedMobile && pendingUserInputs.length > 0 ? (
            <div
              key={`user-input:${pendingUserInputs[0]?.requestId ?? ""}`}
              className={COMPOSER_PANEL_CLASS_NAME}
              data-chat-composer-collapsed-controls="true"
            >
              <ComposerPendingUserInputPanel
                pendingUserInputs={pendingUserInputs}
                isResponding={activePendingIsResponding}
                answers={activePendingDraftAnswers}
                questionIndex={activePendingQuestionIndex}
                onToggleOption={onSelectActivePendingUserInputOption}
                onAdvance={onAdvanceActivePendingUserInput}
                onPrevious={onPreviousActivePendingUserInputQuestion}
                onSkipQuestion={onSkipActivePendingUserInputQuestion}
                onDismiss={onDismissActivePendingUserInput}
                autoResolutionSnoozed={activePendingAutoResolutionSnoozed}
                onSnoozeAutoResolution={onSnoozeActivePendingUserInput}
                {...(onRespondToInteraction ? { onRespondToInteraction } : {})}
                {...(onResolveInteractionUrl ? { onResolveInteractionUrl } : {})}
              />
              <div
                className="px-3 pb-3 sm:px-4"
                hidden={Boolean(activePendingUserInput?.interaction)}
              >
                <div
                  data-chat-composer-mobile-pending-compact="true"
                  className={cn(
                    "flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background/60 p-1.5 pl-3 transition-colors duration-(--duration-fast) hover:bg-background",
                    !activePendingProgress?.activeQuestion?.multiSelect && "p-0",
                  )}
                >
                  <button
                    type="button"
                    className={cn(
                      "min-w-0 flex-1 truncate bg-transparent py-1.5 text-left text-sm",
                      activePendingProgress?.customAnswer
                        ? "text-foreground"
                        : "text-subtle-foreground",
                      !activePendingProgress?.activeQuestion?.multiSelect && "px-3 py-2",
                    )}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={expandMobileComposer}
                    aria-label={uiText("Write custom answer", undefined, undefined, uiLocale)}
                  >
                    {activePendingProgress?.customAnswer ||
                      uiText("Write custom answer", undefined, undefined, uiLocale)}
                  </button>
                  {activePendingProgress?.activeQuestion?.multiSelect ? (
                    <ComposerPrimaryActions
                      compact
                      pendingAction={pendingPrimaryAction}
                      isRunning={false}
                      recoveryStopAvailable={recoveryStopAvailable}
                      connectingStopAvailable={connectingStopAvailable}
                      pinnedStopAvailable={pinnedStopAvailable}
                      stopInFlight={stopInFlight}
                      isSendBusy={isComposerPrimaryActionBusy}
                      isConnecting={isConnecting}
                      isEnvironmentUnavailable={environmentUnavailable !== null}
                      hasSendableContent={false}
                      postSubmitInterruptGuardActive={postSubmitInterruptGuardActive}
                      preserveComposerFocusOnPointerDown
                      onArmPostSubmitInterruptGuard={armPostSubmitInterruptGuard}
                      onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                      onInterrupt={handleInterruptPrimaryAction}
                    />
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {showCollapsedMobilePromptRow ? (
            // Collapsed (keyboard down) on touch devices shows only a single
            // compact prompt row (+ optional attachment count pill, and an inline
            // Stop control while a turn is running) so the timeline gets max
            // vertical space. Tapping expands the composer with its full toolbar.
            <div className="flex items-center gap-2 px-3 py-2">
              <button
                type="button"
                className={cn(
                  "min-w-0 flex-1 truncate bg-transparent py-0 text-left text-[16px] leading-relaxed focus:outline-none",
                  (activePendingProgress ? activePendingProgress.customAnswer : prompt.trim())
                    ? "text-foreground"
                    : "text-subtle-foreground",
                )}
                onPointerDown={(event) => event.preventDefault()}
                onClick={expandMobileComposer}
                aria-label={uiText("Expand composer", undefined, undefined, uiLocale)}
              >
                {activePendingProgress
                  ? activePendingProgress.customAnswer ||
                    uiPresentation.getPENDING_ANSWER_PLACEHOLDER()
                  : prompt.trim() || uiText("Ask anything…", undefined, undefined, uiLocale)}
              </button>
              {composerImages.length + composerFiles.length > 0 ? (
                // The image preview strip is hidden while collapsed, so surface
                // a compact count pill to reassure the user their attachments
                // are still there. Tapping it expands the composer to manage them.
                <button
                  type="button"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground focus:outline-none"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={expandMobileComposer}
                  aria-label={uiText(
                    "{count, plural, one {# attachment} other {# attachments}} attached — expand composer",
                    {
                      count: composerImages.length + composerFiles.length,
                    },
                    undefined,
                    uiLocale,
                  )}
                >
                  <ImageIcon aria-hidden="true" className="size-3" />
                  {uiText(
                    "{count, plural, one {# attachment} other {# attachments}}",
                    {
                      count: composerImages.length + composerFiles.length,
                    },
                    undefined,
                    uiLocale,
                  )}
                </button>
              ) : null}
              {compactStop}
            </div>
          ) : null}

          <div
            className={cn(
              "relative px-3 pb-2 sm:px-4",
              hasComposerHeader ? "pt-2.5 sm:pt-3" : "pt-3.5 sm:pt-4",
              (isComposerCollapsedMobile || activePendingUserInput?.interaction) && "hidden",
            )}
          >
            {composerMenuOpen && !isComposerApprovalState && (
              <div
                data-composer-suggestions=""
                className="absolute inset-x-0 bottom-full z-20 mb-2 origin-bottom animate-enter-rise px-1"
              >
                <ComposerCommandMenu
                  items={composerMenuItems}
                  isLoading={isComposerMenuLoading}
                  triggerKind={composerTriggerKind}
                  groupSlashCommandSections={
                    composerTrigger?.kind === "slash-command" &&
                    composerTrigger.query.trim().length === 0
                  }
                  emptyStateText={composerMenuEmptyState}
                  statusText={
                    composerTriggerKind === "slash-command" && selectedProvider === "claudeAgent"
                      ? commandsInput === null
                        ? uiText(
                            "Claude commands load once this chat connects.",
                            undefined,
                            undefined,
                            uiLocale,
                          )
                        : discoveredCommands.status === "loading"
                          ? uiText("Refreshing Claude commands…", undefined, undefined, uiLocale)
                          : discoveredCommands.status === "unavailable"
                            ? uiText(
                                "Claude commands unavailable. Reopen to retry, or type one.",
                                undefined,
                                undefined,
                                uiLocale,
                              )
                            : undefined
                      : undefined
                  }
                  activeItemId={activeComposerMenuItem?.id ?? null}
                  onHighlightedItemChange={onComposerMenuItemHighlighted}
                  onSelect={onSelectComposerItem}
                />
              </div>
            )}

            {providerIssue ? (
              <p role="status" className="mb-2 text-xs text-muted-foreground">
                {providerIssue}
              </p>
            ) : null}
            {props.queueEditing ? (
              <div className="mb-2 flex animate-enter-rise flex-wrap items-center gap-2 rounded-lg border border-border p-2 text-xs">
                <span className="grow">
                  {uiText(
                    "Editing queued message. Your draft is saved.",
                    undefined,
                    undefined,
                    uiLocale,
                  )}
                </span>
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    isSendBusy ||
                    blockedComposerAttachments ||
                    !composerSendState.hasSendableContent
                  }
                  onClick={props.onSaveQueueEdit}
                >
                  {uiText("Save to queue", undefined, undefined, uiLocale)}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={isSendBusy}
                  onClick={props.onCancelQueueEdit}
                >
                  {uiText("Cancel editing", undefined, undefined, uiLocale)}
                </Button>
              </div>
            ) : null}
            {composerFiles.length > 0 && !isComposerCollapsedMobile ? (
              <div
                ref={composerFilesListRef}
                className="mb-3 flex flex-wrap gap-2"
                aria-label={uiText("Uploaded file copies", undefined, undefined, uiLocale)}
              >
                {composerFiles.map((file) => {
                  const sameDestination =
                    file.environmentId === environmentId && file.targetThreadId === activeThreadId;
                  return file.status === "ready" && file.attachment && sameDestination ? (
                    <FileAttachmentPill
                      key={file.id}
                      attachment={file.attachment}
                      environmentId={file.environmentId}
                      onRemove={() => removeComposerFile(file.id)}
                    />
                  ) : (
                    <FileAttachmentPendingPill
                      key={file.id}
                      name={file.name}
                      sizeBytes={file.sizeBytes}
                      status={!sameDestination ? "failed" : file.status}
                      error={
                        !sameDestination
                          ? uiText(
                              "Uploaded to another destination. Remove and select again.",
                              undefined,
                              undefined,
                              uiLocale,
                            )
                          : file.error
                      }
                      onRetry={
                        file.status === "failed" && file.file && sameDestination
                          ? () => queueFileUpload(file)
                          : undefined
                      }
                      onRemove={() => removeComposerFile(file.id)}
                    />
                  );
                })}
                {fileDraftPersistenceFailed ? (
                  <span role="alert" className="basis-full text-xs text-destructive-foreground">
                    {uiText(
                      "These file handles could not be saved in browser storage. Keep this page open and free storage before reloading.",
                      undefined,
                      undefined,
                      uiLocale,
                    )}
                  </span>
                ) : null}
              </div>
            ) : null}
            {!isComposerCollapsedMobile &&
              !isComposerApprovalState &&
              pendingUserInputs.length === 0 &&
              composerImages.length > 0 && (
                <div ref={composerImagesListRef} className="mb-3 flex flex-wrap gap-2">
                  {composerImages.map((image) => (
                    <div
                      key={image.id}
                      className="relative h-16 w-16 overflow-hidden rounded-lg border border-border bg-background"
                    >
                      {image.previewUrl ? (
                        <button
                          type="button"
                          className="h-full w-full cursor-zoom-in"
                          aria-label={uiText(
                            "Preview {value0}",
                            { value0: image.name },
                            undefined,
                            uiLocale,
                          )}
                          onClick={() => {
                            const preview = buildExpandedImagePreview(composerImages, image.id);
                            if (!preview) return;
                            onExpandImage(preview);
                          }}
                        >
                          <RelayAwarePreviewImage
                            src={image.previewUrl}
                            alt={image.name}
                            className="h-full w-full object-cover"
                          />
                        </button>
                      ) : (
                        <div className="flex h-full w-full items-center justify-center px-1 text-center text-2xs text-muted-foreground">
                          {image.name}
                        </div>
                      )}
                      {nonPersistedComposerImageIdSet.has(image.id) && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                role="img"
                                aria-label={uiText(
                                  "Draft attachment may not persist",
                                  undefined,
                                  undefined,
                                  uiLocale,
                                )}
                                className="absolute left-1 top-1 inline-flex items-center justify-center rounded-sm bg-background/85 p-0.5 text-warning-foreground"
                              >
                                <CircleAlertIcon className="size-3" />
                              </span>
                            }
                          />
                          <TooltipPopup
                            side="top"
                            className="max-w-64 whitespace-normal leading-tight"
                          >
                            {uiText(
                              "Draft attachment could not be saved locally and may be lost on navigation.",
                              undefined,
                              undefined,
                              uiLocale,
                            )}
                          </TooltipPopup>
                        </Tooltip>
                      )}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="absolute right-1 top-1 bg-background/80 hover:bg-background/90"
                        onClick={() => removeComposerImage(image.id)}
                        aria-label={uiText(
                          "Remove {value0}",
                          { value0: image.name },
                          undefined,
                          uiLocale,
                        )}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

            <div className="relative">
              <ComposerPromptEditor
                editorRef={composerEditorRef}
                value={
                  isComposerApprovalState
                    ? ""
                    : activePendingProgress
                      ? activePendingProgress.customAnswer
                      : prompt
                }
                cursor={composerCursor}
                skills={selectedProviderSkills}
                focusRequestRevision={composerFocusRequestRevision}
                {...(isOnScreenKeyboardDevice ? { className: "max-h-36" } : {})}
                onChange={onPromptChange}
                onCommandKeyDown={onComposerCommandKey}
                onPaste={onComposerPaste}
                placeholder={
                  isComposerApprovalState
                    ? uiText("Approve or decline to continue", undefined, undefined, uiLocale)
                    : activePendingProgress
                      ? uiPresentation.getPENDING_ANSWER_PLACEHOLDER()
                      : environmentUnavailable
                        ? uiText(
                            "{state, select, connecting {{environment} is connecting} other {{environment} is disconnected}}",
                            {
                              environment: environmentUnavailable.label,
                              state:
                                environmentUnavailable.connectionState === "connecting"
                                  ? "connecting"
                                  : "disconnected",
                            },
                            undefined,
                            uiLocale,
                          )
                        : phase === "disconnected" && (activeThread?.messages.length ?? 0) > 0
                          ? uiText("Ask for follow-up changes…", undefined, undefined, uiLocale)
                          : composerSkillsSupported
                            ? uiText(
                                "Ask anything · $ skills · / commands",
                                undefined,
                                undefined,
                                uiLocale,
                              )
                            : uiText("Ask anything · / commands", undefined, undefined, uiLocale)
                }
                disabled={composerEditorDisabled}
                cafeSecretTone={cafeSecrets.issue ? "error" : "secret"}
              />
            </div>
            {cafeSecrets.issue && !isComposerApprovalState ? (
              <p
                role="alert"
                data-testid="composer-cafe-secret-error"
                className="mt-1.5 text-xs leading-snug text-destructive-foreground"
              >
                {cafeSecretIssueMessage(cafeSecrets.issue, uiLocale)}
              </p>
            ) : null}
          </div>

          {/* Bottom toolbar. Hidden while collapsed on mobile so vertical reading
              space stays clear; visible whenever expanded on mobile or on desktop. */}
          {activePendingUserInput?.interaction ||
          isComposerCollapsedMobile ? null : activePendingApproval ? (
            <div className="flex min-w-0 items-center justify-end gap-2 px-2.5 pb-2.5 sm:px-3 sm:pb-3">
              {!isOnScreenKeyboardDevice ? (
                <ComposerTaskProgress
                  open={taskPopoverOpen}
                  onOpenChange={setTaskPopoverOpen}
                  activeTaskCount={activity?.taskCount}
                  activeAgentCount={activity?.agentCount}
                  providerTasks={providerTasks}
                  scheduledFollowups={scheduledFollowups}
                  plan={activePlan}
                  subagents={activeSubagents}
                  onOpenSubagentDetail={onOpenSubagentDetail}
                  sessionRailVisible={sessionRailVisible}
                  {...(onShowSessionRail ? { onShowOnSide: onShowSessionRail } : {})}
                />
              ) : null}
              <ComposerPendingApprovalActions
                requestId={activePendingApproval.requestId}
                defaultToNo={activePendingApproval.defaultToNo === true}
                suppressAlwaysAllowRule={activePendingApproval.suppressAlwaysAllowRule === true}
                networkApproval={activePendingApproval.networkApproval !== undefined}
                isResponding={respondingRequestIds.includes(activePendingApproval.requestId)}
                onRespondToApproval={onRespondToApproval}
              />
            </div>
          ) : (
            <div
              data-chat-composer-footer="true"
              data-chat-composer-footer-compact={isComposerFooterCompact ? "true" : "false"}
              data-chat-composer-collapsed-controls="true"
              className={cn(
                // A tiny pane beside an open sidebar can be narrower than
                // Tasks plus the primary actions. Let those actions use a
                // second row instead of overflowing the usable chat width.
                "flex min-w-0 flex-nowrap items-center justify-between gap-2 overflow-visible px-2.5 pb-2.5 sm:px-3 sm:pb-3 @max-[20rem]/composer:flex-wrap",
                isComposerFooterCompact ? "gap-1.5" : "gap-2 sm:gap-0",
              )}
            >
              <div className="-m-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto p-1 [scrollbar-width:none] @max-[22rem]/composer:gap-0 [&::-webkit-scrollbar]:hidden">
                <ComposerAttachImageButton
                  preserveComposerFocusOnPointerDown
                  disabled={
                    pluginAccount || pendingUserInputs.length > 0 || activeThreadId === null
                  }
                  onClick={openComposerImagePicker}
                />
                <ComposerConnectors
                  key={deliveryChoiceKey}
                  environmentId={environmentId}
                  threadId={activeThreadId}
                  provider={selectedProvider}
                  instanceId={selectedInstanceId}
                  displayName={selectedProviderEntry?.displayName ?? selectedProvider}
                  session={activeThread?.session ?? null}
                  connected={commandsConnected}
                />
                <ProviderModelPicker
                  quotaEnvironment={{ environmentId, connected: commandsConnected }}
                  compact={isComposerFooterCompact}
                  activeInstanceId={selectedInstanceId}
                  model={selectedModelForPickerWithCustomFallback}
                  lockedProvider={lockedProvider}
                  lockedContinuationGroupKey={lockedContinuationGroupKey}
                  instanceEntries={providerInstanceEntries}
                  keybindings={keybindings}
                  modelOptionsByInstance={modelOptionsByInstance}
                  celestial={celestialPicker}
                  open={isComposerModelPickerOpen}
                  {...(composerProviderState.modelPickerIconClassName
                    ? {
                        activeProviderIconClassName: composerProviderState.modelPickerIconClassName,
                      }
                    : {})}
                  onOpenChange={(open) => {
                    setIsComposerModelPickerOpen(open);
                  }}
                  onRequestModelsRefresh={requestProviderModelsRefresh}
                  onInstanceModelChange={handleProviderModelSelect}
                />

                <CompactComposerControlsMenu
                  celestial={celestialPicker !== null}
                  showPlanSidebar={showPlanSidebarToggle}
                  planSidebarOpen={planSidebarOpen}
                  showGoalControl={goalControlsSupported}
                  goalStatus={activeThread?.goal?.status ?? null}
                  traitsMenuContent={providerTraitsMenuContent}
                  daybreakMenuContent={providerDaybreakMenuContent}
                  subagentConcurrencyControl={concurrencyMenuItem}
                  codexContextWindowControl={contextMenuItem}
                  providerActions={providerActions}
                  traitsTriggerLabel={
                    !celestialPicker && (providerTraitsMenuContent || providerDaybreakMenuContent)
                      ? composerProviderState.traitsTriggerLabel
                      : null
                  }
                  thinkingLevel={celestialPicker ? null : thinkingLevel}
                  onTogglePlanSidebar={togglePlanSidebar}
                  onOpenGoal={onOpenGoalDialog}
                  open={isComposerControlsMenuOpen}
                  onOpenChange={setIsComposerControlsMenuOpen}
                />
                {selectedProvider === "axiom" ? (
                  <AxiomWebSearchControl
                    enabled={composerDraft.axiomWebEnabled === true}
                    disabled={
                      pendingUserInputs.length > 0 ||
                      isConnecting ||
                      environmentUnavailable !== null ||
                      isSendBusy
                    }
                    compact={isComposerFooterCompact}
                    onChange={(enabled) =>
                      useComposerDraftStore
                        .getState()
                        .setAxiomWebEnabled(composerDraftTarget, enabled, selectedInstanceId)
                    }
                  />
                ) : null}
              </div>

              {/* Keep task progress outside the horizontally scrolling provider
                  controls so the status remains legible on narrow desktop screens.
                  Omitted on mobile to keep the model & thinking level roomy. */}
              {!isOnScreenKeyboardDevice ? (
                <ComposerTaskProgress
                  open={taskPopoverOpen}
                  onOpenChange={setTaskPopoverOpen}
                  activeTaskCount={activity?.taskCount}
                  activeAgentCount={activity?.agentCount}
                  providerTasks={providerTasks}
                  scheduledFollowups={scheduledFollowups}
                  plan={activePlan}
                  subagents={activeSubagents}
                  onOpenSubagentDetail={onOpenSubagentDetail}
                  sessionRailVisible={sessionRailVisible}
                  {...(onShowSessionRail ? { onShowOnSide: onShowSessionRail } : {})}
                />
              ) : null}

              {/* Right side: dictation plus send / stop button */}
              <div
                data-chat-composer-actions="right"
                data-chat-composer-primary-actions-compact={
                  isComposerPrimaryActionsCompact ? "true" : "false"
                }
                className="ml-2 flex shrink-0 flex-nowrap items-center justify-end gap-1.5 sm:gap-2 @max-[20rem]/composer:ml-auto"
              >
                <ComposerFooterPrimaryActions
                  compact={isComposerPrimaryActionsCompact}
                  activeContextWindow={activeContextWindow}
                  accountRateLimits={selectedAccountRateLimits}
                  quotaStatus={accountQuotaStatus(selectedProviderStatus)}
                  quotaContext={quotaContext}
                  geminiQuotaTarget={
                    commandsConnected
                      ? geminiQuotaTarget(environmentId, selectedProviderStatus)
                      : undefined
                  }
                  usageResetAction={
                    <ProviderUsageResetButton
                      key={`${environmentId}:${selectedProviderStatus?.instanceId ?? ""}`}
                      provider={selectedProviderStatus}
                      request={(input) =>
                        requireEnvironmentConnection(environmentId).client.server.usageReset(input)
                      }
                    />
                  }
                  subagentConcurrency={concurrencyPresentation}
                  codexContextWindow={contextPresentation}
                  sessionRailVisible={sessionRailVisible}
                  {...(onShowSessionRail ? { onShowSessionRail } : {})}
                  pendingAction={pendingPrimaryAction}
                  isRunning={phase === "running"}
                  recoveryStopAvailable={recoveryStopAvailable}
                  connectingStopAvailable={connectingStopAvailable}
                  pinnedStopAvailable={pinnedStopAvailable}
                  stopInFlight={stopInFlight}
                  isSendBusy={isComposerPrimaryActionBusy}
                  isQueueEditing={props.queueEditing ?? false}
                  isConnecting={isConnecting}
                  isEnvironmentUnavailable={environmentUnavailable !== null}
                  hasSendableContent={composerSendState.hasSendableContent && !providerIssue}
                  postSubmitInterruptGuardActive={postSubmitInterruptGuardActive}
                  pendingStatusLabel={composerPendingStatusLabel}
                  dictationAction={renderComposerDictationButton()}
                  preserveComposerFocusOnPointerDown
                  onArmPostSubmitInterruptGuard={armPostSubmitInterruptGuard}
                  onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                  onInterrupt={handleInterruptPrimaryAction}
                />
              </div>
            </div>
          )}
        </div>
      </div>
      {concurrencyKey ? (
        <SubagentConcurrencyControl
          key={concurrencyEditorKey}
          open={concurrencyEditorOpen}
          onOpenChange={setConcurrencyEditorOpen}
          provider={selectedProvider}
          supported={concurrencySupported}
          override={desiredSubagentLimits?.[concurrencyKey]}
          presentation={concurrencyPresentation}
          isRunning={phase === "running"}
          onChange={saveSubagentLimit}
        />
      ) : null}
      {selectedProvider === "codex" && contextPresentation ? (
        <CodexContextWindowControl
          key={contextEditorKey}
          open={contextPanel === "window" || (contextPanel === "compaction" && canEditCompaction)}
          compactionOnly={contextPanel === "compaction"}
          onOpenChange={(open) => {
            if (!open) setContextPanel(null);
          }}
          supported={contextSupported}
          override={desiredContextOverride}
          inherited={inheritedContext}
          postTurn={postTurn}
          presentation={contextPresentation}
          onChange={saveContextOverride}
        />
      ) : null}
    </form>
  );
});

// Finite source-owned labels/helpers only; no received or user data.
const UI_PRESENTATION_SOURCES = {
  STEERING_DELIVERY_PRESENTATION,
  automaticSteerRetryStatus,
  getPENDING_ANSWER_PLACEHOLDER,
  queuedAutomaticSteerCountLabel,
  queuedMessageCountLabel,
  renderProviderTraitsMenuContent,
  steeringCountLabel,
};
