import { useUiLocale } from "~/i18n";
("use client");

import { uiText } from "@cafecode/shared/i18n";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { useHasOnScreenKeyboard, useIsMobile } from "~/hooks/useMediaQuery";
import { triggerHaptic } from "~/lib/haptics";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";

const DialogCreateHandle = DialogPrimitive.createHandle;

const Dialog = DialogPrimitive.Root;

const DialogPortal = DialogPrimitive.Portal;

function DialogTrigger(props: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogClose(props: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogBackdrop({ className, ...props }: DialogPrimitive.Backdrop.Props) {
  return (
    <DialogPrimitive.Backdrop
      className={cn(
        // The scrim lives here rather than on the viewport so it fades with
        // the dialog. Only opacity transitions; animating the blur radius
        // would re-rasterize the backdrop on every frame.
        "fixed inset-0 z-50 bg-white/48 backdrop-blur-[2px] transition-opacity duration-(--duration-slow) ease-out data-ending-style:opacity-0 data-starting-style:opacity-0 data-ending-style:duration-(--duration-fast) data-ending-style:ease-in dark:bg-black/28",
        className,
      )}
      data-slot="dialog-backdrop"
      {...props}
    />
  );
}

function DialogViewport({ className, ...props }: DialogPrimitive.Viewport.Props) {
  return (
    <DialogPrimitive.Viewport
      className={cn(
        "fixed inset-0 z-50 grid grid-rows-[1fr_auto_3fr] justify-items-center p-4",
        className,
      )}
      data-slot="dialog-viewport"
      {...props}
    />
  );
}

function hasScrolledDownAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let current = target instanceof Element ? target : null;
  while (current && current !== boundary) {
    if (current.scrollHeight > current.clientHeight + 1 && current.scrollTop > 0) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function DialogPopup({
  className,
  children,
  showCloseButton = true,
  bottomStickOnMobile = true,
  style,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean;
  bottomStickOnMobile?: boolean;
}) {
  const uiLocale = useUiLocale();
  const isMobileOrTouch = useHasOnScreenKeyboard() || useIsMobile();
  const swipeEnabled = bottomStickOnMobile && isMobileOrTouch;
  const swipeCloseRef = useRef<HTMLButtonElement | null>(null);
  const [dragY, setDragY] = useState(0);
  const [swiping, setSwiping] = useState(false);
  const gestureRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    status: "pending" | "locked" | "rejected";
    thresholdHapticFired: boolean;
  } | null>(null);

  const resetSwipe = useCallback(() => {
    gestureRef.current = null;
    setSwiping(false);
    setDragY(0);
  }, []);

  const handleTouchStart: NonNullable<DialogPrimitive.Popup.Props["onTouchStart"]> = (event) => {
    onTouchStart?.(event);
    if (!swipeEnabled || event.touches.length !== 1) {
      gestureRef.current = null;
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) return;
    if (hasScrolledDownAncestor(event.target, event.currentTarget)) {
      gestureRef.current = null;
      return;
    }
    gestureRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      startTime: Date.now(),
      status: "pending",
      thresholdHapticFired: false,
    };
  };

  const handleTouchMove: NonNullable<DialogPrimitive.Popup.Props["onTouchMove"]> = (event) => {
    onTouchMove?.(event);
    const gesture = gestureRef.current;
    if (!gesture || !swipeEnabled) return;
    if (event.touches.length !== 1) {
      resetSwipe();
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) return;
    const dx = touch.clientX - gesture.startX;
    const dy = touch.clientY - gesture.startY;
    if (gesture.status === "rejected") return;
    if (gesture.status === "pending") {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (
        dy > 10 &&
        dy > Math.abs(dx) * 1.4 &&
        !hasScrolledDownAncestor(event.target, event.currentTarget)
      ) {
        gesture.status = "locked";
        setSwiping(true);
      } else {
        gesture.status = "rejected";
        return;
      }
    }
    const clampedY = Math.max(0, dy);
    setDragY(clampedY);
    if (!gesture.thresholdHapticFired && clampedY >= 88) {
      gesture.thresholdHapticFired = true;
      triggerHaptic("gestureThreshold");
    } else if (clampedY < 88) {
      gesture.thresholdHapticFired = false;
    }
  };

  const handleTouchEnd: NonNullable<DialogPrimitive.Popup.Props["onTouchEnd"]> = (event) => {
    onTouchEnd?.(event);
    const gesture = gestureRef.current;
    if (!gesture || gesture.status !== "locked") {
      resetSwipe();
      return;
    }
    const touch = event.changedTouches.item(0);
    const dy = touch ? Math.max(0, touch.clientY - gesture.startY) : 0;
    const duration = Math.max(1, Date.now() - gesture.startTime);
    const velocity = dy / duration;
    resetSwipe();
    if (dy >= 88 || (dy >= 40 && velocity >= 0.45)) {
      if (!gesture.thresholdHapticFired) triggerHaptic("gestureThreshold");
      swipeCloseRef.current?.click();
    }
  };

  const handleTouchCancel: NonNullable<DialogPrimitive.Popup.Props["onTouchCancel"]> = (event) => {
    onTouchCancel?.(event);
    resetSwipe();
  };

  return (
    <DialogPortal>
      {/* Nested dialogs keep their own scrim layer, as the viewport scrim did. */}
      <DialogBackdrop forceRender />
      <DialogViewport
        className={cn(bottomStickOnMobile && "max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12")}
      >
        <DialogPrimitive.Popup
          className={cn(
            "-translate-y-[calc(1.25rem*var(--nested-dialogs))] relative row-start-2 flex max-h-full min-h-0 w-full min-w-0 max-w-lg scale-[calc(1-0.1*var(--nested-dialogs))] flex-col rounded-2xl border bg-popover not-dark:bg-clip-padding text-popover-foreground opacity-[calc(1-0.1*var(--nested-dialogs))] shadow-lg/5 transition-[scale,opacity,translate] will-change-transform before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-2xl)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] data-nested:data-ending-style:translate-y-8 data-nested:data-starting-style:translate-y-8 data-nested-dialog-open:origin-top dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
            // Enter: fade, scale from 0.97 and a 4px rise (slow, ease-out).
            // Exit: fade and scale only, faster with ease-in. The nested-dialog
            // translate/scale above still applies through the same transition.
            "duration-(--duration-slow) ease-out data-starting-style:translate-y-1 data-starting-style:scale-97 data-starting-style:opacity-0 data-ending-style:scale-97 data-ending-style:opacity-0 data-ending-style:duration-(--duration-fast) data-ending-style:ease-in",
            bottomStickOnMobile &&
              "max-sm:max-w-none max-sm:rounded-none max-sm:rounded-t-2xl max-sm:border-x-0 max-sm:border-t max-sm:border-b-0 max-sm:opacity-[calc(1-min(var(--nested-dialogs),1))] max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4 max-sm:before:hidden max-sm:before:rounded-none",
            className,
          )}
          data-slot="dialog-popup"
          style={{
            ...style,
            ...(dragY > 0 || swiping
              ? {
                  transform: `translate3d(0, ${dragY}px, 0)`,
                  transition: "none",
                }
              : {}),
          }}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchCancel}
          {...props}
        >
          {bottomStickOnMobile ? (
            <div
              aria-hidden="true"
              className="mx-auto mt-2.5 mb-0.5 h-1 w-9 shrink-0 rounded-full bg-border-strong/80 sm:hidden"
            />
          ) : null}
          {children}
          {swipeEnabled ? (
            <DialogPrimitive.Close ref={swipeCloseRef} hidden tabIndex={-1} aria-hidden="true" />
          ) : null}
          {showCloseButton && (
            <DialogPrimitive.Close
              aria-label={uiText("Close", undefined, undefined, uiLocale)}
              className={cn(
                "absolute end-2 top-2",
                bottomStickOnMobile && "max-sm:pointer-coarse:sr-only",
              )}
              render={<Button size="icon" variant="ghost" />}
            >
              <XIcon />
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Popup>
      </DialogViewport>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pb-3 max-sm:pb-4",
        className,
      )}
      data-slot="dialog-header"
      {...props}
    />
  );
}

function DialogFooter({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & {
  variant?: "default" | "bare";
}) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 px-6 sm:flex-row sm:justify-end sm:rounded-b-[calc(var(--radius-2xl)-1px)]",
        variant === "default" && "border-t bg-muted/72 py-4",
        variant === "bare" &&
          "in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pt-3 pt-4 pb-6",
        className,
      )}
      data-slot="dialog-footer"
      {...props}
    />
  );
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      className={cn("font-heading font-semibold text-xl leading-none", className)}
      data-slot="dialog-title"
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="dialog-description"
      {...props}
    />
  );
}

function DialogPanel({
  className,
  scrollFade = true,
  ...props
}: React.ComponentProps<"div"> & { scrollFade?: boolean }) {
  return (
    <ScrollArea scrollFade={scrollFade}>
      <div
        className={cn(
          "p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-header])]:pt-1 in-[[data-slot=dialog-popup]:has([data-slot=dialog-footer]:not(.border-t))]:pb-1",
          className,
        )}
        data-slot="dialog-panel"
        {...props}
      />
    </ScrollArea>
  );
}

export {
  DialogCreateHandle,
  Dialog,
  DialogTrigger,
  DialogPortal,
  DialogClose,
  DialogBackdrop,
  DialogBackdrop as DialogOverlay,
  DialogPopup,
  DialogPopup as DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogViewport,
};
