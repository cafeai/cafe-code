import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { type ApprovalRequestId } from "@cafecode/contracts";
import { memo, useEffect, useEffectEvent, useRef, useState } from "react";
import { type PendingUserInput } from "../../session-logic";
import {
  derivePendingUserInputProgress,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { CheckIcon } from "lucide-react";
import { useHorizontalCanvasSwipe } from "../../hooks/useTouchGestures";
import { triggerHaptic } from "../../lib/haptics";
import { cn } from "~/lib/utils";
import { useChatPane } from "../../chatPaneContext";
import {
  ComposerInteractionCard,
  type ComposerInteractionCallbacks,
} from "./ComposerInteractionCard";

interface PendingUserInputPanelProps extends ComposerInteractionCallbacks {
  pendingUserInputs: PendingUserInput[];
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionLabel: string) => void;
  onAdvance: () => void;
  onPrevious?: () => void;
  onSkipQuestion: (requestId: ApprovalRequestId, questionId: string) => void;
  onDismiss: (requestId: ApprovalRequestId) => void;
  autoResolutionSnoozed: boolean;
  onSnoozeAutoResolution: () => void;
}

const CODEX_USER_INPUT_HIDDEN_GRACE_MS = 60_000;
const CODEX_USER_INPUT_AUTO_RESOLUTION_MS = 120_000;

export const ComposerPendingUserInputPanel = memo(function ComposerPendingUserInputPanel({
  pendingUserInputs,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onPrevious,
  onSkipQuestion,
  onDismiss,
  autoResolutionSnoozed,
  onSnoozeAutoResolution,
  onRespondToInteraction,
  onResolveInteractionUrl,
}: PendingUserInputPanelProps) {
  if (pendingUserInputs.length === 0) return null;
  const activePrompt = pendingUserInputs[0];
  if (!activePrompt) return null;
  if (activePrompt.interaction)
    return (
      <ComposerInteractionCard
        key={activePrompt.requestId}
        requestId={activePrompt.requestId}
        interaction={activePrompt.interaction}
        {...(onRespondToInteraction ? { onRespondToInteraction } : {})}
        {...(onResolveInteractionUrl ? { onResolveInteractionUrl } : {})}
      />
    );

  return (
    <ComposerPendingUserInputCard
      key={activePrompt.requestId}
      prompt={activePrompt}
      isResponding={isResponding}
      answers={answers}
      questionIndex={questionIndex}
      onToggleOption={onToggleOption}
      onAdvance={onAdvance}
      {...(onPrevious ? { onPrevious } : {})}
      onSkipQuestion={onSkipQuestion}
      onDismiss={onDismiss}
      autoResolutionSnoozed={autoResolutionSnoozed}
      onSnoozeAutoResolution={onSnoozeAutoResolution}
    />
  );
});

const ComposerPendingUserInputCard = memo(function ComposerPendingUserInputCard({
  prompt,
  isResponding,
  answers,
  questionIndex,
  onToggleOption,
  onAdvance,
  onPrevious,
  onSkipQuestion,
  onDismiss,
  autoResolutionSnoozed,
  onSnoozeAutoResolution,
}: {
  prompt: PendingUserInput;
  isResponding: boolean;
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  onToggleOption: (questionId: string, optionLabel: string) => void;
  onAdvance: () => void;
  onPrevious?: () => void;
  onSkipQuestion: (requestId: ApprovalRequestId, questionId: string) => void;
  onDismiss: (requestId: ApprovalRequestId) => void;
  autoResolutionSnoozed: boolean;
  onSnoozeAutoResolution: () => void;
}) {
  const uiLocale = useUiLocale();

  const pane = useChatPane();
  const progress = derivePendingUserInputProgress(
    prompt.questions,
    answers,
    questionIndex,
    prompt.supportsUnanswered === true,
  );
  const activeQuestion = progress.activeQuestion;
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const onAdvanceRef = useRef(onAdvance);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    onAdvanceRef.current = onAdvance;
  }, [onAdvance]);

  // Clear auto-advance timer on unmount
  useEffect(() => {
    return () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (prompt.isBlocking || autoResolutionSnoozed) {
      return;
    }
    const requestedAtMs = Date.parse(prompt.createdAt);
    if (!Number.isFinite(requestedAtMs)) {
      return;
    }
    const visibleAtMs = requestedAtMs + CODEX_USER_INPUT_HIDDEN_GRACE_MS;
    const deadlineMs = requestedAtMs + CODEX_USER_INPUT_AUTO_RESOLUTION_MS;
    let intervalId: number | null = null;
    let revealTimeoutId: number | null = null;

    const beginVisibleCountdown = () => {
      const tick = () => {
        const nextNow = Date.now();
        setNowMs(nextNow);
        if (nextNow >= deadlineMs && intervalId !== null) {
          window.clearInterval(intervalId);
          intervalId = null;
        }
      };
      tick();
      if (Date.now() < deadlineMs) {
        intervalId = window.setInterval(tick, 1_000);
      }
    };

    const delayUntilVisible = visibleAtMs - Date.now();
    if (delayUntilVisible > 0) {
      revealTimeoutId = window.setTimeout(beginVisibleCountdown, delayUntilVisible);
    } else {
      beginVisibleCountdown();
    }

    return () => {
      if (revealTimeoutId !== null) window.clearTimeout(revealTimeoutId);
      if (intervalId !== null) window.clearInterval(intervalId);
    };
  }, [autoResolutionSnoozed, prompt.createdAt, prompt.isBlocking]);

  const handleOptionSelection = useEffectEvent((questionId: string, optionLabel: string) => {
    onSnoozeAutoResolution();
    onToggleOption(questionId, optionLabel);
    if (activeQuestion?.multiSelect) {
      return;
    }
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
    }
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      onAdvanceRef.current();
    }, 200);
  });

  // Keyboard shortcut: number keys 1-9 select corresponding options when focus is
  // outside editable fields. Multi-select prompts toggle options in place; single-
  // select prompts keep the existing auto-advance behavior.
  useEffect(() => {
    if (!activeQuestion || isResponding) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (!pane.active || !pane.visible || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      if (
        target instanceof HTMLElement &&
        target.closest('[contenteditable]:not([contenteditable="false"])')
      ) {
        return;
      }
      const digit = Number.parseInt(event.key, 10);
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return;
      const optionIndex = digit - 1;
      if (optionIndex >= activeQuestion.options.length) return;
      const option = activeQuestion.options[optionIndex];
      if (!option) return;
      event.preventDefault();
      handleOptionSelection(activeQuestion.id, option.label);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [activeQuestion, isResponding, pane.active, pane.visible]);

  const questionSwipeHandlers = useHorizontalCanvasSwipe({
    enabled: prompt.questions.length > 1 && !isResponding,
    allowInsideDialogOrDrawer: true,
    onSwipeLeft: () => {
      if (!progress.isLastQuestion) {
        triggerHaptic("tick");
        onAdvance();
      }
    },
    onSwipeRight: () => {
      if (questionIndex > 0) {
        triggerHaptic("tick");
        onPrevious?.();
      }
    },
  });

  if (!activeQuestion) {
    return null;
  }

  const requestedAtMs = Date.parse(prompt.createdAt);
  const countdownVisibleAtMs = requestedAtMs + CODEX_USER_INPUT_HIDDEN_GRACE_MS;
  const countdownDeadlineMs = requestedAtMs + CODEX_USER_INPUT_AUTO_RESOLUTION_MS;
  const countdownText =
    !prompt.isBlocking &&
    !autoResolutionSnoozed &&
    Number.isFinite(requestedAtMs) &&
    nowMs >= countdownVisibleAtMs
      ? nowMs < countdownDeadlineMs
        ? uiText(
            "Continues automatically in {seconds}s",
            {
              seconds: Math.max(1, Math.ceil((countdownDeadlineMs - nowMs) / 1_000)),
            },
            undefined,
            uiLocale,
          )
        : uiText("Continuing automatically", undefined, undefined, uiLocale)
      : null;

  return (
    <div
      className="px-4 py-3 touch-pan-y sm:px-5"
      onPointerDownCapture={onSnoozeAutoResolution}
      onTouchStart={questionSwipeHandlers.onTouchStart}
      onTouchMove={questionSwipeHandlers.onTouchMove}
      onTouchEnd={questionSwipeHandlers.onTouchEnd}
      onTouchCancel={questionSwipeHandlers.onTouchCancel}
    >
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2">
          {prompt.questions.length > 1 ? (
            <>
              <span className="flex h-5 items-center rounded-sm bg-muted px-1.5 text-2xs font-medium tabular-nums text-muted-foreground">
                {questionIndex + 1}/{prompt.questions.length}
              </span>
              <span className="flex items-center gap-1" aria-hidden="true">
                {prompt.questions.map((entry, idx) => (
                  <span
                    key={entry.id}
                    className={cn(
                      "h-1.5 rounded-full transition-all",
                      idx === questionIndex ? "w-3 bg-primary" : "w-1.5 bg-muted-foreground/35",
                    )}
                  />
                ))}
              </span>
            </>
          ) : null}
          <span className="label-overline">{activeQuestion.header}</span>
        </div>
        {countdownText ? (
          <span className="ml-auto text-2xs tabular-nums text-subtle-foreground">
            {countdownText}
          </span>
        ) : null}
      </div>
      <p className="mt-1.5 text-sm text-foreground">{activeQuestion.question}</p>
      {activeQuestion.multiSelect ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {uiText("Select one or more.", undefined, undefined, uiLocale)}
        </p>
      ) : null}
      <div className="mt-3 space-y-1">
        {activeQuestion.options.map((option, index) => {
          const isSelected = progress.selectedOptionLabels.includes(option.label);
          const shortcutKey = index < 9 ? index + 1 : null;
          return (
            <button
              key={`${activeQuestion.id}:${option.label}`}
              type="button"
              disabled={isResponding}
              onClick={() => handleOptionSelection(activeQuestion.id, option.label)}
              className={cn(
                "focus-ring group flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors duration-(--duration-fast)",
                isSelected
                  ? "border-primary/40 bg-primary/8 text-foreground"
                  : "border-transparent bg-muted/40 text-foreground hover:border-border hover:bg-accent",
                isResponding && "opacity-50 cursor-not-allowed",
              )}
            >
              {shortcutKey !== null ? (
                <kbd
                  className={cn(
                    "flex size-5 shrink-0 items-center justify-center rounded-sm text-2xs font-medium tabular-nums transition-colors duration-(--duration-fast) [@media(hover:none)_and_(pointer:coarse)]:hidden",
                    isSelected
                      ? "bg-primary/16 text-primary"
                      : "bg-muted text-subtle-foreground group-hover:text-muted-foreground",
                  )}
                >
                  {shortcutKey}
                </kbd>
              ) : null}
              <div className="min-w-0 flex-1">
                <span className="text-sm font-medium">{option.label}</span>
                {option.description && option.description !== option.label ? (
                  <span className="ml-2 text-xs text-muted-foreground">{option.description}</span>
                ) : null}
              </div>
              {isSelected ? <CheckIcon className="size-3.5 shrink-0 text-primary" /> : null}
            </button>
          );
        })}
      </div>
      {prompt.supportsUnanswered === true ? (
        <div className="mt-3 flex items-center justify-end gap-3">
          <button
            type="button"
            className="focus-ring rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
            disabled={isResponding || progress.activeDraft?.unanswered === "skipped"}
            onClick={() => {
              // Retire the exact card's queued option advance before an
              // explicit disposition. It must not submit a different choice
              // after the user has skipped or dismissed this request.
              if (autoAdvanceTimerRef.current !== null) {
                window.clearTimeout(autoAdvanceTimerRef.current);
                autoAdvanceTimerRef.current = null;
              }
              onSkipQuestion(prompt.requestId, activeQuestion.id);
            }}
          >
            {progress.activeDraft?.unanswered === "skipped"
              ? uiText("Skipped", undefined, undefined, uiLocale)
              : uiText("Skip", undefined, undefined, uiLocale)}
          </button>
          <button
            type="button"
            className="focus-ring rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
            disabled={isResponding}
            onClick={() => {
              if (autoAdvanceTimerRef.current !== null) {
                window.clearTimeout(autoAdvanceTimerRef.current);
                autoAdvanceTimerRef.current = null;
              }
              onDismiss(prompt.requestId);
            }}
          >
            {uiText("Dismiss", undefined, undefined, uiLocale)}
          </button>
        </div>
      ) : null}
    </div>
  );
});
