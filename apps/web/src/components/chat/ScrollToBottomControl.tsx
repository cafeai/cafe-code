import { uiText } from "@cafecode/shared/i18n";
import { ChevronDownIcon, EyeOffIcon } from "lucide-react";
import { useRef, useState, type ComponentProps } from "react";

import { useUiLocale } from "~/i18n";
import { triggerHaptic } from "~/lib/haptics";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

type PopoverChangeDetails = Parameters<
  NonNullable<ComponentProps<typeof Popover>["onOpenChange"]>
>[1];

/**
 * Presentational review control only. Hiding this pill must not mean following
 * the live tail: the caller owns dismissal and the actual physical-bottom edge.
 * Hovering or focusing the pill reveals the optional hide action without a
 * separate trailing menu trigger.
 */
export function ScrollToBottomControl({
  onScrollToBottom,
  onHideUntilBottom,
}: {
  readonly onScrollToBottom: () => void;
  readonly onHideUntilBottom: () => void;
}) {
  const uiLocale = useUiLocale();
  const [open, setOpen] = useState(false);
  const suppressRestoredFocusRef = useRef(false);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const primaryRef = useRef<HTMLButtonElement | null>(null);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number } | null>(null);
  const swipeStateRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    locked: boolean;
    thresholdHapticFired: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const optionsLabel = uiText("Scroll to bottom options", undefined, undefined, uiLocale);

  const close = () => {
    // The caller may keep the pill mounted after the action. Returning focus
    // during the popup exit must not recreate that just-dismissed disclosure.
    suppressRestoredFocusRef.current = true;
    setOpen(false);
  };
  const revealOnFocus = () => {
    // Escape returns keyboard focus to the pill. That restoration is not a new
    // inspection request; opening again would make Escape ineffective. A
    // subsequent blur or genuine hover entry permits another disclosure.
    if (suppressRestoredFocusRef.current) return;
    setOpen(true);
  };
  const handleOpenChange = (nextOpen: boolean, details: PopoverChangeDetails) => {
    if (details.reason === "trigger-press") {
      // Cancel only Base UI's popup toggle, never the browser click. The main
      // button's own onClick still invokes the existing scroll action once.
      details.cancel();
      close();
      return;
    }
    if (details.reason === "trigger-hover" || details.reason === "trigger-focus") {
      if (!nextOpen) {
        const focused = document.activeElement;
        if (
          focused === primaryRef.current ||
          (focused !== null && popupRef.current?.contains(focused))
        ) {
          details.cancel();
          return;
        }
      }
    } else if (!nextOpen) {
      suppressRestoredFocusRef.current = details.reason === "escape-key";
    }
    if (nextOpen) {
      suppressRestoredFocusRef.current = false;
    }
    setOpen(nextOpen);
  };

  const swipeDistance = dragOffset
    ? Math.max(Math.abs(dragOffset.x), Math.max(0, dragOffset.y))
    : 0;

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
      <div
        data-scroll-to-bottom-control="true"
        className="pointer-events-auto flex max-w-full items-center rounded-full border border-border bg-raised text-muted-foreground shadow-sm animate-enter-rise touch-none"
        style={
          dragOffset
            ? {
                transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)`,
                opacity: Math.max(0.25, 1 - swipeDistance / 88),
                transition: "none",
              }
            : undefined
        }
        onTouchStart={(event) => {
          suppressNextClickRef.current = false;
          if (event.touches.length !== 1) {
            swipeStateRef.current = null;
            return;
          }
          const touch = event.touches.item(0);
          if (!touch) return;
          swipeStateRef.current = {
            startX: touch.clientX,
            startY: touch.clientY,
            startTime: Date.now(),
            locked: false,
            thresholdHapticFired: false,
          };
        }}
        onTouchMove={(event) => {
          const swipe = swipeStateRef.current;
          if (!swipe || event.touches.length !== 1) {
            swipeStateRef.current = null;
            setDragOffset(null);
            return;
          }
          const touch = event.touches.item(0);
          if (!touch) return;
          const dx = touch.clientX - swipe.startX;
          const dy = touch.clientY - swipe.startY;
          if (!swipe.locked) {
            if (
              (dy > 8 && dy > Math.abs(dx) * 1.1) ||
              (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.1)
            ) {
              swipe.locked = true;
              suppressNextClickRef.current = true;
            } else {
              return;
            }
          }
          const clampedY = Math.max(-12, dy);
          setDragOffset({ x: dx, y: clampedY });
          const armed = clampedY >= 32 || Math.abs(dx) >= 48;
          if (armed && !swipe.thresholdHapticFired) {
            swipe.thresholdHapticFired = true;
            triggerHaptic("tick");
          }
        }}
        onTouchEnd={(event) => {
          const swipe = swipeStateRef.current;
          swipeStateRef.current = null;
          setDragOffset(null);
          if (!swipe || !swipe.locked) return;
          const touch = event.changedTouches.item(0);
          const dx = touch ? touch.clientX - swipe.startX : 0;
          const dy = touch ? touch.clientY - swipe.startY : 0;
          const duration = Math.max(1, Date.now() - swipe.startTime);
          const speed = Math.hypot(dx, Math.max(0, dy)) / duration;
          if (
            dy >= 32 ||
            Math.abs(dx) >= 48 ||
            (Math.hypot(dx, Math.max(0, dy)) >= 20 && speed >= 0.4)
          ) {
            if (!swipe.thresholdHapticFired) triggerHaptic("tick");
            close();
            onHideUntilBottom();
          }
        }}
        onTouchCancel={() => {
          swipeStateRef.current = null;
          setDragOffset(null);
        }}
        onClickCapture={(event) => {
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false;
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <PopoverTrigger
          ref={primaryRef}
          openOnHover
          delay={0}
          closeDelay={100}
          onFocus={revealOnFocus}
          onBlur={() => {
            suppressRestoredFocusRef.current = false;
          }}
          onClick={() => {
            close();
            onScrollToBottom();
          }}
          render={
            <Button
              data-scroll-to-bottom-primary="true"
              variant="ghost"
              size="xs"
              className="h-auto gap-1.5 rounded-full px-3 py-1 text-xs text-muted-foreground transition-colors duration-(--duration-fast) hover:text-foreground sm:text-xs"
            />
          }
        >
          <ChevronDownIcon className="size-3.5" aria-hidden="true" />
          {uiText("Scroll to bottom", undefined, undefined, uiLocale)}
        </PopoverTrigger>
      </div>
      <PopoverPopup
        ref={popupRef}
        data-scroll-to-bottom-popup="true"
        aria-label={optionsLabel}
        side="top"
        align="center"
        initialFocus={false}
        viewportClassName="p-1 [--viewport-inline-padding:0]"
      >
        <Button
          data-scroll-to-bottom-hide="true"
          variant="ghost"
          size="sm"
          className="h-auto min-h-7 max-w-full justify-start whitespace-normal px-2 py-1 text-xs sm:text-xs"
          onClick={() => {
            close();
            onHideUntilBottom();
          }}
        >
          <EyeOffIcon className="size-3.5" aria-hidden="true" />
          {uiText("Hide until bottom", undefined, undefined, uiLocale)}
        </Button>
      </PopoverPopup>
    </Popover>
  );
}
