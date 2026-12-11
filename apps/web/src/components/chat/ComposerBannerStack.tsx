import { useUiLocale } from "~/i18n";
import { uiText } from "@cafecode/shared/i18n";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { XIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { triggerHaptic } from "~/lib/haptics";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";

/**
 * Exits use the fast motion token (docs/style-guide.md: exits are faster than
 * entrances). The timeout must match --duration-fast because the dismissed
 * banner is removed only after its exit finishes. Reduced motion keeps the
 * fade but drops the travel, matching the global entrance rule.
 */
const DISMISS_TRANSITION_MS = 120;
const frontExitStyle = {
  opacity: 0,
  transform: "translate3d(0, 4rem, 0)",
} satisfies CSSProperties;
const stackedExitStyle = {
  opacity: 0,
  transform: "translate3d(0, 7rem, 0)",
} satisfies CSSProperties;
const reducedMotionExitStyle = { opacity: 0 } satisfies CSSProperties;
const restingStyle = {
  opacity: 1,
  transform: "translate3d(0, 0, 0)",
} satisfies CSSProperties;
const exitTransitionStyle = {
  transition: `transform ${DISMISS_TRANSITION_MS}ms var(--ease-in), opacity ${DISMISS_TRANSITION_MS}ms var(--ease-in)`,
  willChange: "transform, opacity",
} satisfies CSSProperties;

export interface ComposerBannerStackItem {
  readonly id: string;
  readonly variant: "error" | "info" | "success" | "warning";
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly dismissLabel?: string;
  readonly onDismiss?: () => void;
}

interface ComposerBannerStackProps {
  readonly className?: string;
  readonly items: ReadonlyArray<ComposerBannerStackItem>;
}

export function ComposerBannerStack({ className, items }: ComposerBannerStackProps) {
  const [exitingItemId, setExitingItemId] = useState<string | null>(null);
  const [stackExpanded, setStackExpanded] = useState(false);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const dismissTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (exitingItemId && !items.some((item) => item.id === exitingItemId)) {
      setExitingItemId(null);
    }
    if (items.length <= 1 && stackExpanded) {
      setStackExpanded(false);
    }
  }, [exitingItemId, items, stackExpanded]);

  useEffect(() => {
    return () => {
      if (dismissTimeoutRef.current) {
        clearTimeout(dismissTimeoutRef.current);
      }
    };
  }, []);

  if (items.length === 0) {
    return null;
  }

  const frontItem = items[0];
  if (!frontItem) {
    return null;
  }
  const stackedItems = items.slice(1);
  const hasStack = stackedItems.length > 0;
  const showCollapsedStackCap = hasStack && exitingItemId !== frontItem.id && !stackExpanded;

  const requestDismiss = (item: ComposerBannerStackItem) => {
    if (!item.onDismiss || exitingItemId) {
      return;
    }
    setExitingItemId(item.id);
    if (dismissTimeoutRef.current) {
      clearTimeout(dismissTimeoutRef.current);
    }
    dismissTimeoutRef.current = setTimeout(() => {
      dismissTimeoutRef.current = null;
      item.onDismiss?.();
    }, DISMISS_TRANSITION_MS);
  };

  return (
    <div
      className={cn("group/banner-stack mx-auto mb-2 max-w-208", className)}
      data-banner-stack-expanded={stackExpanded ? "true" : "false"}
    >
      <div
        className={cn(
          "relative",
          hasStack ? "group-hover/banner-stack:z-50 group-focus-within/banner-stack:z-50" : null,
          hasStack && stackExpanded ? "z-50" : null,
        )}
      >
        {showCollapsedStackCap ? (
          <button
            type="button"
            className={cn(
              "absolute inset-x-0 -top-3 z-0 mx-auto block h-3 rounded-t-xl",
              "border border-b-0 border-warning/24 bg-background/96 shadow-[0_6px_18px_rgba(0,0,0,0.06)]",
              "transition-opacity duration-(--duration-fast) ease-out",
              "group-hover/banner-stack:opacity-0 group-focus-within/banner-stack:opacity-0",
            )}
            style={{ width: "96%" }}
            aria-label={uiText("Expand stacked notices")}
            data-banner-stack-expand-cap="true"
            onClick={() => setStackExpanded(true)}
          />
        ) : null}
        <SwipeableBannerCard
          // Keyed so a banner promoted from the stack (or a new one) enters once.
          key={frontItem.id}
          className={cn(
            "relative z-10 animate-enter-rise",
            exitingItemId === frontItem.id ? "pointer-events-none" : null,
          )}
          style={{
            ...exitTransitionStyle,
            ...(exitingItemId === frontItem.id
              ? reducedMotion
                ? reducedMotionExitStyle
                : frontExitStyle
              : restingStyle),
          }}
          canSwipeDismiss={Boolean(frontItem.onDismiss) && exitingItemId === null}
          canSwipeExpand={hasStack && !stackExpanded}
          canSwipeCollapse={hasStack && stackExpanded}
          onSwipeDismiss={() => requestDismiss(frontItem)}
          onSwipeExpand={() => setStackExpanded(true)}
          onSwipeCollapse={() => setStackExpanded(false)}
        >
          <ComposerBannerStackAlert
            item={frontItem}
            exiting={exitingItemId === frontItem.id}
            onDismissRequest={() => requestDismiss(frontItem)}
          />
        </SwipeableBannerCard>
        {hasStack ? (
          <div
            data-banner-stack-tray="true"
            className={cn(
              "pointer-events-none absolute inset-x-0 bottom-[calc(100%+0.5rem)] z-20 space-y-2 opacity-0",
              "transition-[opacity,transform] duration-(--duration-base) ease-out motion-reduce:translate-y-0",
              "translate-y-1 transform-gpu will-change-[opacity,transform]",
              "group-hover/banner-stack:pointer-events-auto group-hover/banner-stack:translate-y-0 group-hover/banner-stack:opacity-100",
              "group-focus-within/banner-stack:pointer-events-auto group-focus-within/banner-stack:translate-y-0 group-focus-within/banner-stack:opacity-100",
              stackExpanded && "pointer-events-auto translate-y-0 opacity-100",
            )}
          >
            {stackedItems.map((item) => (
              <SwipeableBannerCard
                key={item.id}
                className={cn(exitingItemId === item.id ? "pointer-events-none" : null)}
                style={{
                  ...exitTransitionStyle,
                  ...(exitingItemId === item.id
                    ? reducedMotion
                      ? reducedMotionExitStyle
                      : stackedExitStyle
                    : restingStyle),
                }}
                canSwipeDismiss={Boolean(item.onDismiss) && exitingItemId === null}
                onSwipeDismiss={() => requestDismiss(item)}
              >
                <ComposerBannerStackAlert
                  item={item}
                  exiting={exitingItemId === item.id}
                  onDismissRequest={() => requestDismiss(item)}
                />
              </SwipeableBannerCard>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function SwipeableBannerCard({
  className,
  style,
  canSwipeDismiss,
  canSwipeExpand = false,
  canSwipeCollapse = false,
  onSwipeDismiss,
  onSwipeExpand,
  onSwipeCollapse,
  children,
}: {
  readonly className?: string;
  readonly style: CSSProperties;
  readonly canSwipeDismiss: boolean;
  readonly canSwipeExpand?: boolean;
  readonly canSwipeCollapse?: boolean;
  readonly onSwipeDismiss?: () => void;
  readonly onSwipeExpand?: () => void;
  readonly onSwipeCollapse?: () => void;
  readonly children: ReactNode;
}) {
  const [dragX, setDragX] = useState(0);
  const [swiping, setSwiping] = useState(false);
  const swipeRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    mode: "pending" | "horizontal" | "vertical" | "rejected";
    thresholdHapticFired: boolean;
  } | null>(null);

  return (
    <div
      className={cn(className, "touch-pan-y")}
      data-cafe-swipe-ignore={swiping ? "true" : undefined}
      style={
        swiping
          ? {
              ...style,
              transform: `translate3d(${dragX}px, 0, 0)`,
              opacity: Math.max(0.2, 1 - Math.abs(dragX) / 180),
              transition: "none",
            }
          : style
      }
      onTouchStart={(event) => {
        if (event.touches.length !== 1) {
          swipeRef.current = null;
          return;
        }
        const touch = event.touches.item(0);
        if (!touch) return;
        swipeRef.current = {
          startX: touch.clientX,
          startY: touch.clientY,
          startTime: Date.now(),
          mode: "pending",
          thresholdHapticFired: false,
        };
      }}
      onTouchMove={(event) => {
        const swipe = swipeRef.current;
        if (!swipe || event.touches.length !== 1) {
          swipeRef.current = null;
          setSwiping(false);
          setDragX(0);
          return;
        }
        const touch = event.touches.item(0);
        if (!touch) return;
        const dx = touch.clientX - swipe.startX;
        const dy = touch.clientY - swipe.startY;
        if (swipe.mode === "rejected") return;
        if (swipe.mode === "pending") {
          if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
          if (canSwipeDismiss && Math.abs(dx) > Math.abs(dy) * 1.3) {
            swipe.mode = "horizontal";
            setSwiping(true);
          } else if ((canSwipeExpand && dy < -18) || (canSwipeCollapse && dy > 18)) {
            swipe.mode = "vertical";
          } else {
            swipe.mode = "rejected";
            return;
          }
        }
        if (swipe.mode === "horizontal") {
          setDragX(dx);
          if (!swipe.thresholdHapticFired && Math.abs(dx) >= 72) {
            swipe.thresholdHapticFired = true;
            triggerHaptic("tick");
          }
        }
      }}
      onTouchEnd={(event) => {
        const swipe = swipeRef.current;
        swipeRef.current = null;
        if (!swipe) return;
        const touch = event.changedTouches.item(0);
        const dx = touch ? touch.clientX - swipe.startX : 0;
        const dy = touch ? touch.clientY - swipe.startY : 0;
        const duration = Math.max(1, Date.now() - swipe.startTime);
        const velocity = Math.abs(dx) / duration;
        setSwiping(false);
        setDragX(0);
        if (swipe.mode === "horizontal" && canSwipeDismiss) {
          if (Math.abs(dx) >= 72 || (Math.abs(dx) >= 36 && velocity >= 0.45)) {
            if (!swipe.thresholdHapticFired) triggerHaptic("tick");
            onSwipeDismiss?.();
          }
        } else if (swipe.mode === "vertical") {
          if (canSwipeExpand && dy <= -24) {
            triggerHaptic("tick");
            onSwipeExpand?.();
          } else if (canSwipeCollapse && dy >= 24) {
            onSwipeCollapse?.();
          }
        }
      }}
      onTouchCancel={() => {
        swipeRef.current = null;
        setSwiping(false);
        setDragX(0);
      }}
    >
      {children}
    </div>
  );
}

function ComposerBannerStackAlert({
  item,
  exiting,
  onDismissRequest,
}: {
  readonly item: ComposerBannerStackItem;
  readonly exiting: boolean;
  readonly onDismissRequest: () => void;
}) {
  const uiLocale = useUiLocale();

  const dismissOnly = item.onDismiss && !item.actions;

  return (
    <Alert variant={item.variant}>
      {item.icon}
      <AlertTitle>{item.title}</AlertTitle>
      {item.description ? <AlertDescription>{item.description}</AlertDescription> : null}
      {item.actions || item.onDismiss ? (
        <AlertAction
          className={
            dismissOnly
              ? "max-sm:col-start-3 max-sm:row-start-1 max-sm:mt-0 max-sm:self-start"
              : undefined
          }
        >
          {item.actions}
          {item.onDismiss ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={
                item.dismissLabel ?? uiText("Dismiss warning", undefined, undefined, uiLocale)
              }
              disabled={exiting}
              onClick={onDismissRequest}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </AlertAction>
      ) : null}
    </Alert>
  );
}
