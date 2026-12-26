import { useUiLocale } from "~/i18n";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEventHandler,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { uiText } from "@cafecode/shared/i18n";
import { LoaderCircleIcon, MicIcon, SquareIcon } from "lucide-react";

import type { ComposerDictationPhase } from "~/hooks/useComposerDictation";
import { triggerHaptic } from "~/lib/haptics";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Spin } from "../ui/spinner";

const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

const DICTATION_GLYPH_CLASS_NAME =
  "absolute transition-[opacity,scale] duration-(--duration-fast) ease-out";
const HIDDEN_GLYPH_CLASS_NAME = "scale-75 opacity-0";

export const ComposerDictationButton = memo(function ComposerDictationButton(props: {
  readonly phase: ComposerDictationPhase;
  readonly statusMessage: string;
  readonly disabled?: boolean;
  readonly preserveComposerFocusOnPointerDown?: boolean;
  readonly className?: string;
  readonly onToggle: () => void;
  readonly onStart?: () => void;
  readonly onStop?: () => void;
  readonly onCancel?: () => void;
}) {
  const uiLocale = useUiLocale();
  const [holdMode, setHoldMode] = useState<"idle" | "holding" | "cancelling">("idle");
  const holdTimerRef = useRef<number | null>(null);
  const suppressNextClickRef = useRef(false);
  const holdStateRef = useRef<{
    startX: number;
    startY: number;
    held: boolean;
    locked: boolean;
    cancelled: boolean;
  } | null>(null);

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearHoldTimer();
    };
  }, [clearHoldTimer]);

  const isRecording = props.phase === "recording";
  const isTransitioning = props.phase === "starting" || props.phase === "finalizing";

  const handleTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLButtonElement>) => {
      suppressNextClickRef.current = false;
      clearHoldTimer();
      setHoldMode("idle");
      if (isRecording || isTransitioning || props.disabled || event.touches.length !== 1) {
        holdStateRef.current = null;
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      const state = {
        startX: touch.clientX,
        startY: touch.clientY,
        held: false,
        locked: false,
        cancelled: false,
      };
      holdStateRef.current = state;
      holdTimerRef.current = window.setTimeout(() => {
        holdTimerRef.current = null;
        if (holdStateRef.current !== state || state.cancelled) return;
        state.held = true;
        suppressNextClickRef.current = true;
        setHoldMode("holding");
        triggerHaptic("longPress");
        if (props.onStart) {
          props.onStart();
        } else {
          props.onToggle();
        }
      }, 300);
    },
    [clearHoldTimer, isRecording, isTransitioning, props],
  );

  const handleTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLButtonElement>) => {
      const state = holdStateRef.current;
      if (!state || event.touches.length !== 1) return;
      const touch = event.touches.item(0);
      if (!touch) return;
      const dx = touch.clientX - state.startX;
      const dy = touch.clientY - state.startY;
      if (!state.held) {
        if (Math.hypot(dx, dy) > 12) {
          clearHoldTimer();
          holdStateRef.current = null;
        }
        return;
      }
      if (state.locked || state.cancelled) return;
      if (dx <= -64) {
        state.cancelled = true;
        setHoldMode("cancelling");
        triggerHaptic("reject");
        if (props.onCancel) {
          props.onCancel();
        } else {
          props.onToggle();
        }
        return;
      }
      if (dy <= -48) {
        state.locked = true;
        setHoldMode("idle");
        triggerHaptic("confirm");
      }
    },
    [clearHoldTimer, props],
  );

  const handleTouchEnd = useCallback(() => {
    clearHoldTimer();
    const state = holdStateRef.current;
    holdStateRef.current = null;
    setHoldMode("idle");
    if (!state || !state.held || state.locked || state.cancelled) {
      return;
    }
    if (props.onStop) {
      props.onStop();
    } else {
      props.onToggle();
    }
  }, [clearHoldTimer, props]);

  const handleTouchCancel = useCallback(() => {
    clearHoldTimer();
    const state = holdStateRef.current;
    holdStateRef.current = null;
    setHoldMode("idle");
    if (state?.held && !state.locked && !state.cancelled) {
      if (props.onCancel) {
        props.onCancel();
      } else {
        props.onToggle();
      }
    }
  }, [clearHoldTimer, props]);
  const label =
    props.phase === "starting"
      ? uiText("Connecting microphone", undefined, undefined, uiLocale)
      : props.phase === "recording"
        ? uiText("Stop dictation", undefined, undefined, uiLocale)
        : props.phase === "finalizing"
          ? uiText("Finishing dictation", undefined, undefined, uiLocale)
          : props.disabled
            ? uiText(
                "Dictation unavailable while the composer is busy",
                undefined,
                undefined,
                uiLocale,
              )
            : uiText("Start dictation", undefined, undefined, uiLocale);

  return (
    <span className="relative inline-flex items-center">
      {holdMode !== "idle" ? (
        <span
          role="status"
          data-composer-dictation-status=""
          className="pointer-events-none absolute right-0 bottom-full mb-2 whitespace-nowrap rounded-full border border-border bg-popover px-2.5 py-1 text-2xs font-medium text-popover-foreground shadow-md animate-enter-rise"
        >
          {holdMode === "cancelling"
            ? uiText("Cancelled", undefined, undefined, uiLocale)
            : uiText("← Slide to cancel · ↑ Lock", undefined, undefined, uiLocale)}
        </span>
      ) : null}
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className={cn(
          "shrink-0 rounded-full text-muted-foreground transition-[color,background-color,box-shadow] duration-(--duration-fast) hover:text-foreground",
          isRecording &&
            "bg-destructive/10 text-destructive-foreground hover:bg-destructive/15 hover:text-destructive-foreground",
          isTransitioning && "text-subtle-foreground",
          props.className,
        )}
        disabled={isTransitioning || props.disabled}
        aria-label={label}
        aria-pressed={isRecording}
        data-composer-dictation="true"
        data-composer-dictation-phase={props.phase}
        {...(props.preserveComposerFocusOnPointerDown
          ? { onPointerDown: preventPointerFocus }
          : {})}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onClick={() => {
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false;
            return;
          }
          props.onToggle();
        }}
      >
        {/* The three glyphs stay mounted and crossfade so a phase change reads
            as one control changing state. Only the visible spinner animates.
            Dictation has its own explicit stop affordance; the primary arrow
            remains a Send/queue action and never impersonates this control. */}
        <span
          aria-hidden="true"
          className="relative inline-flex size-4 items-center justify-center"
        >
          <Spin
            active={isTransitioning}
            data-dictation-glyph="spinner"
            data-visible={isTransitioning}
            className={cn(
              DICTATION_GLYPH_CLASS_NAME,
              "size-4",
              !isTransitioning && HIDDEN_GLYPH_CLASS_NAME,
            )}
          >
            <LoaderCircleIcon />
          </Spin>
          <SquareIcon
            data-dictation-glyph="stop"
            data-visible={isRecording && !isTransitioning}
            className={cn(
              DICTATION_GLYPH_CLASS_NAME,
              "size-3 fill-current",
              !isRecording || isTransitioning ? HIDDEN_GLYPH_CLASS_NAME : null,
            )}
          />
          <MicIcon
            data-dictation-glyph="mic"
            data-visible={!isRecording && !isTransitioning}
            className={cn(
              DICTATION_GLYPH_CLASS_NAME,
              "size-4",
              isRecording || isTransitioning ? HIDDEN_GLYPH_CLASS_NAME : null,
            )}
          />
        </span>
      </Button>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {props.statusMessage}
      </span>
    </span>
  );
});
