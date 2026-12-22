import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { useHasOnScreenKeyboard, useIsMobile } from "~/hooks/useMediaQuery";
import { triggerHaptic } from "~/lib/haptics";
import { cn } from "~/lib/utils";

export type SwipeRowActionTone = "primary" | "neutral" | "destructive" | "warning";

export interface SwipeRowButtonSpec {
  readonly label: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly tone?: SwipeRowActionTone;
  readonly disabled?: boolean;
  readonly onTrigger: () => void;
}

export interface SwipeRowActionConfig extends SwipeRowButtonSpec {
  readonly secondaryAction?: SwipeRowButtonSpec;
}

interface SwipeableRowProps {
  readonly leftAction?: SwipeRowActionConfig | undefined;
  readonly rightAction?: SwipeRowActionConfig | undefined;
  readonly disabled?: boolean;
  readonly forceEnable?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

const REVEAL_THRESHOLD_PX = 28;
const SINGLE_COMMIT_THRESHOLD_PX = 108;
const DOUBLE_COMMIT_THRESHOLD_PX = 168;
const COMMIT_VELOCITY_PX_PER_MS = 0.55;
const DIRECTION_REVERSAL_HYSTERESIS_PX = 8;
const SINGLE_ACTION_WIDTH_PX = 68;
const DOUBLE_ACTION_WIDTH_PX = 128;
const SINGLE_MAX_OFFSET_PX = 156;
const DOUBLE_MAX_OFFSET_PX = 216;

function toneClassName(tone: SwipeRowActionTone | undefined): string {
  switch (tone) {
    case "destructive":
      return "bg-destructive text-white";
    case "warning":
      return "bg-amber-600 text-white dark:bg-amber-500 dark:text-black";
    case "primary":
      return "bg-primary text-primary-foreground";
    case "neutral":
    default:
      return "bg-muted text-foreground";
  }
}

function trayWidthForAction(config: SwipeRowActionConfig | undefined): number {
  if (!config) return 0;
  return config.secondaryAction ? DOUBLE_ACTION_WIDTH_PX : SINGLE_ACTION_WIDTH_PX;
}

function commitThresholdForAction(config: SwipeRowActionConfig | undefined): number {
  if (!config) return SINGLE_COMMIT_THRESHOLD_PX;
  return config.secondaryAction ? DOUBLE_COMMIT_THRESHOLD_PX : SINGLE_COMMIT_THRESHOLD_PX;
}

function maxOffsetForAction(config: SwipeRowActionConfig | undefined): number {
  if (!config) return 0;
  return config.secondaryAction ? DOUBLE_MAX_OFFSET_PX : SINGLE_MAX_OFFSET_PX;
}

function isOutwardCommitEligible(
  side: "left" | "right",
  action: SwipeRowActionConfig | undefined,
  baseOffset: number,
  dx: number,
  offset: number,
  velocity?: number,
): boolean {
  if (!action || action.disabled) return false;
  const sign = side === "left" ? 1 : -1;
  const signedOffset = offset * sign;
  const signedBase = baseOffset * sign;
  const outwardDx = dx * sign;
  if (signedOffset <= 0 || signedBase < 0 || outwardDx <= 0) {
    return false;
  }
  if (signedOffset >= commitThresholdForAction(action)) {
    return true;
  }
  if (
    !action.secondaryAction &&
    velocity !== undefined &&
    signedOffset >= 40 &&
    outwardDx > 40 &&
    velocity >= COMMIT_VELOCITY_PX_PER_MS
  ) {
    return true;
  }
  return false;
}

export function SwipeableRow({
  leftAction,
  rightAction,
  disabled = false,
  forceEnable = false,
  className,
  children,
}: SwipeableRowProps) {
  const isTouchOrMobile = useHasOnScreenKeyboard() || useIsMobile();
  const enabled =
    (forceEnable || isTouchOrMobile) && !disabled && Boolean(leftAction || rightAction);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [offsetX, setOffsetX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [revealedSide, setRevealedSide] = useState<"left" | "right" | null>(null);
  const [commitPreviewSide, setCommitPreviewSide] = useState<"left" | "right" | null>(null);

  const offsetRef = useRef(0);
  const revealedSideRef = useRef<"left" | "right" | null>(null);
  const suppressNextClickRef = useRef(false);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);

  const leftActionRef = useRef(leftAction);
  leftActionRef.current = leftAction;
  const rightActionRef = useRef(rightAction);
  rightActionRef.current = rightAction;

  const setOffset = useCallback((next: number) => {
    offsetRef.current = next;
    setOffsetX(next);
  }, []);

  const closeTray = useCallback(() => {
    revealedSideRef.current = null;
    setRevealedSide(null);
    setCommitPreviewSide(null);
    setOffset(0);
  }, [setOffset]);

  useEffect(() => {
    if (!enabled) {
      closeTray();
    }
  }, [closeTray, enabled]);

  useEffect(() => {
    if (revealedSide === null) return;
    const handleOutsideTouch = (event: TouchEvent) => {
      const root = rootRef.current;
      if (!root || !(event.target instanceof Node) || root.contains(event.target)) {
        return;
      }
      closeTray();
    };
    window.addEventListener("touchstart", handleOutsideTouch, { capture: true, passive: true });
    return () => {
      window.removeEventListener("touchstart", handleOutsideTouch, { capture: true });
    };
  }, [closeTray, revealedSide]);

  useEffect(() => {
    return () => {
      cleanupWindowListenersRef.current?.();
      cleanupWindowListenersRef.current = null;
    };
  }, []);

  const handleTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      if (!enabled || event.touches.length !== 1) return;
      const touch = event.touches.item(0);
      if (!touch) return;

      cleanupWindowListenersRef.current?.();
      suppressNextClickRef.current = false;

      const startX = touch.clientX;
      const startY = touch.clientY;
      const baseOffset = offsetRef.current;
      const startTime = Date.now();
      let lockState: "pending" | "locked" | "yielded" = "pending";
      let thresholdHapticFired = false;
      let movingDirection: -1 | 0 | 1 = 0;
      let reversalAnchorX = startX;

      const detach = () => {
        window.removeEventListener("touchmove", onWindowTouchMove, { capture: true });
        window.removeEventListener("touchend", onWindowTouchEnd, { capture: true });
        window.removeEventListener("touchcancel", onWindowTouchCancel, { capture: true });
        if (cleanupWindowListenersRef.current === detach) {
          cleanupWindowListenersRef.current = null;
        }
      };

      const clampRowOffset = (rawOffset: number): number => {
        const allowRightSwipe = Boolean(leftActionRef.current) || baseOffset < 0;
        const allowLeftSwipe = Boolean(rightActionRef.current) || baseOffset > 0;
        let clamped = rawOffset;
        if (clamped > 0 && !allowRightSwipe) clamped = 0;
        if (clamped < 0 && !allowLeftSwipe) clamped = 0;
        const maxRight = maxOffsetForAction(leftActionRef.current);
        const maxLeft = -maxOffsetForAction(rightActionRef.current);
        return Math.max(maxLeft, Math.min(maxRight, clamped));
      };

      const updateMovingDirection = (clientX: number) => {
        if (movingDirection === 0) {
          const delta = clientX - startX;
          if (Math.abs(delta) >= DIRECTION_REVERSAL_HYSTERESIS_PX) {
            movingDirection = delta > 0 ? 1 : -1;
            reversalAnchorX = clientX;
          }
          return;
        }
        if (movingDirection === 1) {
          if (clientX > reversalAnchorX) {
            reversalAnchorX = clientX;
          } else if (reversalAnchorX - clientX >= DIRECTION_REVERSAL_HYSTERESIS_PX) {
            movingDirection = -1;
            reversalAnchorX = clientX;
          }
        } else {
          if (clientX < reversalAnchorX) {
            reversalAnchorX = clientX;
          } else if (clientX - reversalAnchorX >= DIRECTION_REVERSAL_HYSTERESIS_PX) {
            movingDirection = 1;
            reversalAnchorX = clientX;
          }
        }
      };

      const onWindowTouchMove = (moveEvent: TouchEvent) => {
        if (lockState === "yielded") return;
        if (moveEvent.touches.length !== 1) {
          lockState = "yielded";
          setDragging(false);
          setCommitPreviewSide(null);
          setOffset(
            revealedSideRef.current === "left"
              ? trayWidthForAction(leftActionRef.current)
              : revealedSideRef.current === "right"
                ? -trayWidthForAction(rightActionRef.current)
                : 0,
          );
          detach();
          return;
        }
        const moveTouch = moveEvent.touches.item(0);
        if (!moveTouch) return;
        const dx = moveTouch.clientX - startX;
        const dy = moveTouch.clientY - startY;

        if (lockState === "pending") {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          if (Math.abs(dy) >= Math.abs(dx)) {
            lockState = "yielded";
            detach();
            return;
          }
          const wantsRight = dx > 0;
          const allowed = wantsRight
            ? Boolean(leftActionRef.current) || baseOffset < 0
            : Boolean(rightActionRef.current) || baseOffset > 0;
          if (!allowed) {
            // Unconfigured side yields cleanly so an enclosing drawer can dismiss.
            lockState = "yielded";
            detach();
            return;
          }
          lockState = "locked";
          suppressNextClickRef.current = true;
          setDragging(true);
        }

        // Claim the horizontal drag ahead of Base UI DrawerViewport's document
        // capture listener so row swipes don't drag an enclosing drawer.
        moveEvent.stopPropagation();
        if (moveEvent.cancelable) {
          moveEvent.preventDefault();
        }

        updateMovingDirection(moveTouch.clientX);
        const nextOffset = clampRowOffset(baseOffset + dx);
        setOffset(nextOffset);

        const activeSide: "left" | "right" | null =
          nextOffset > 0 ? "left" : nextOffset < 0 ? "right" : null;
        const activeConfig =
          activeSide === "left"
            ? leftActionRef.current
            : activeSide === "right"
              ? rightActionRef.current
              : undefined;
        const commitArmed =
          activeSide !== null &&
          movingDirection === (activeSide === "left" ? 1 : -1) &&
          isOutwardCommitEligible(activeSide, activeConfig, baseOffset, dx, nextOffset);
        setCommitPreviewSide(commitArmed ? activeSide : null);
        if (commitArmed && !thresholdHapticFired) {
          thresholdHapticFired = true;
          triggerHaptic("gestureThreshold");
        } else if (!commitArmed) {
          thresholdHapticFired = false;
        }
      };

      const finishGesture = (endEvent: TouchEvent, cancelled: boolean) => {
        detach();
        if (lockState !== "locked") return;
        setDragging(false);
        setCommitPreviewSide(null);

        if (cancelled) {
          closeTray();
          return;
        }

        const endTouch = endEvent.changedTouches.item(0);
        if (endTouch) {
          updateMovingDirection(endTouch.clientX);
        }
        const dx = endTouch ? endTouch.clientX - startX : 0;
        const duration = Math.max(1, Date.now() - startTime);
        const velocity = Math.abs(dx) / duration;
        const finalOffset = offsetRef.current;

        const side: "left" | "right" | null =
          finalOffset > 0 ? "left" : finalOffset < 0 ? "right" : null;
        const action =
          side === "left"
            ? leftActionRef.current
            : side === "right"
              ? rightActionRef.current
              : undefined;

        if (side && action) {
          const sign = side === "left" ? 1 : -1;
          const absFinal = Math.abs(finalOffset);
          if (
            movingDirection === sign &&
            isOutwardCommitEligible(side, action, baseOffset, dx, finalOffset, velocity)
          ) {
            if (!thresholdHapticFired) triggerHaptic("gestureThreshold");
            closeTray();
            action.onTrigger();
            return;
          }
          if (absFinal >= REVEAL_THRESHOLD_PX) {
            revealedSideRef.current = side;
            setRevealedSide(side);
            setOffset(sign * trayWidthForAction(action));
            return;
          }
        }

        closeTray();
      };

      const onWindowTouchEnd = (endEvent: TouchEvent) => finishGesture(endEvent, false);
      const onWindowTouchCancel = (cancelEvent: TouchEvent) => finishGesture(cancelEvent, true);

      cleanupWindowListenersRef.current = detach;
      window.addEventListener("touchmove", onWindowTouchMove, { capture: true, passive: false });
      window.addEventListener("touchend", onWindowTouchEnd, { capture: true, passive: true });
      window.addEventListener("touchcancel", onWindowTouchCancel, { capture: true, passive: true });
    },
    [closeTray, enabled, setOffset],
  );

  const handleClickCapture = useCallback<React.MouseEventHandler<HTMLDivElement>>(
    (event) => {
      const target = event.target;
      const clickedTrayAction =
        target instanceof Element && Boolean(target.closest("[data-swipe-row-actions]"));
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        if (!clickedTrayAction) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
      if (revealedSideRef.current !== null && !clickedTrayAction) {
        // Tapping row content while actions are revealed closes the tray
        // unless the user tapped directly on one of the tray buttons.
        event.preventDefault();
        event.stopPropagation();
        closeTray();
      }
    },
    [closeTray],
  );

  if (!enabled) {
    return <>{children}</>;
  }

  const showLeftTray = Boolean(leftAction) && (offsetX > 2 || revealedSide === "left");
  const showRightTray = Boolean(rightAction) && (offsetX < -2 || revealedSide === "right");
  const isLeftCommittedPreview = dragging && commitPreviewSide === "left";
  const isRightCommittedPreview = dragging && commitPreviewSide === "right";

  const renderTrayAction = (spec: SwipeRowButtonSpec, grow: boolean) => {
    const Icon = spec.icon;
    return (
      <button
        key={spec.label}
        type="button"
        disabled={spec.disabled}
        aria-label={spec.label}
        className={cn(
          "flex h-full min-w-14 flex-col items-center justify-center gap-0.5 px-2.5 text-[11px] font-medium transition-opacity disabled:opacity-45",
          grow ? "flex-1" : "shrink-0",
          toneClassName(spec.tone),
        )}
        onClick={(event) => {
          event.stopPropagation();
          closeTray();
          spec.onTrigger();
        }}
      >
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        <span className="max-w-16 truncate">{spec.label}</span>
      </button>
    );
  };

  return (
    <div
      ref={rootRef}
      data-swipeable-row="true"
      data-swipe-dragging={dragging ? "true" : undefined}
      data-cafe-swipe-ignore={dragging || revealedSide !== null ? "true" : undefined}
      className={cn("relative overflow-hidden touch-pan-y", className)}
      onTouchStart={handleTouchStart}
      onClickCapture={handleClickCapture}
    >
      {showLeftTray && leftAction ? (
        <div
          data-swipe-row-actions="left"
          className="absolute inset-y-0 left-0 flex items-stretch overflow-hidden"
          style={{ width: Math.max(0, offsetX) }}
        >
          {leftAction.secondaryAction && !isLeftCommittedPreview
            ? renderTrayAction(leftAction.secondaryAction, false)
            : null}
          {renderTrayAction(leftAction, true)}
        </div>
      ) : null}

      {showRightTray && rightAction ? (
        <div
          data-swipe-row-actions="right"
          className="absolute inset-y-0 right-0 flex items-stretch overflow-hidden"
          style={{ width: Math.max(0, -offsetX) }}
        >
          {rightAction.secondaryAction && !isRightCommittedPreview
            ? renderTrayAction(rightAction.secondaryAction, false)
            : null}
          {renderTrayAction(rightAction, true)}
        </div>
      ) : null}

      <div
        className={cn(
          "relative z-10 min-w-0",
          !dragging && "transition-transform duration-200 ease-out",
        )}
        style={{
          transform: offsetX !== 0 ? `translate3d(${offsetX}px, 0, 0)` : undefined,
        }}
      >
        {children}
      </div>
    </div>
  );
}
