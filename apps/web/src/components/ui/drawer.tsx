"use client";

import { Drawer as DrawerPrimitive } from "@base-ui/react/drawer";
import { uiText } from "@cafecode/shared/i18n";
import { XIcon } from "lucide-react";
import * as React from "react";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { registerAndroidBackHandler } from "~/environments/android/backHandler";
import { useUiLocale } from "~/i18n";
import { triggerHaptic } from "~/lib/haptics";
import { cn } from "~/lib/utils";

export type DrawerSide = "bottom" | "left" | "right";

interface DrawerStyleContextValue {
  readonly side: DrawerSide;
}

const DrawerStyleContext = React.createContext<DrawerStyleContextValue>({ side: "bottom" });

function defaultSwipeDirectionForSide(
  side: DrawerSide,
): DrawerPrimitive.Root.Props["swipeDirection"] {
  switch (side) {
    case "left":
      return "left";
    case "right":
      return "right";
    case "bottom":
      return "down";
  }
}

function Drawer({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  onSnapPointChange,
  swipeDirection,
  side = "bottom",
  disableBackHandler = false,
  actionsRef: actionsRefProp,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Root> & {
  side?: DrawerSide;
  disableBackHandler?: boolean;
}) {
  const internalActionsRef = React.useRef<DrawerPrimitive.Root.Actions | null>(null);
  const resolvedActionsRef = actionsRefProp ?? internalActionsRef;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const open = openProp ?? uncontrolledOpen;

  const handleOpenChange: React.ComponentProps<typeof DrawerPrimitive.Root>["onOpenChange"] = (
    nextOpen,
    details,
  ) => {
    if (openProp === undefined) {
      setUncontrolledOpen(nextOpen);
    }
    if (!nextOpen && details.reason === "swipe") {
      triggerHaptic("gestureThreshold");
    }
    onOpenChange?.(nextOpen, details);
  };

  const handleSnapPointChange: React.ComponentProps<
    typeof DrawerPrimitive.Root
  >["onSnapPointChange"] = (snapPoint, details) => {
    if (details.reason === "swipe") {
      triggerHaptic("tick");
    }
    onSnapPointChange?.(snapPoint, details);
  };

  React.useEffect(() => {
    if (!open || disableBackHandler) return;
    return registerAndroidBackHandler(() => {
      resolvedActionsRef.current?.close();
      return true;
    });
  }, [disableBackHandler, open, resolvedActionsRef]);

  const contextValue = React.useMemo<DrawerStyleContextValue>(() => ({ side }), [side]);

  return (
    <DrawerStyleContext value={contextValue}>
      <DrawerPrimitive.Root
        {...props}
        actionsRef={resolvedActionsRef}
        defaultOpen={defaultOpen}
        {...(openProp !== undefined ? { open: openProp } : {})}
        swipeDirection={swipeDirection ?? defaultSwipeDirectionForSide(side)}
        onOpenChange={handleOpenChange}
        onSnapPointChange={handleSnapPointChange}
      />
    </DrawerStyleContext>
  );
}

const DrawerPortal = DrawerPrimitive.Portal;

function DrawerTrigger(props: DrawerPrimitive.Trigger.Props) {
  return <DrawerPrimitive.Trigger data-slot="drawer-trigger" {...props} />;
}

function DrawerClose(props: DrawerPrimitive.Close.Props) {
  return <DrawerPrimitive.Close data-slot="drawer-close" {...props} />;
}

function DrawerSwipeArea(props: DrawerPrimitive.SwipeArea.Props) {
  return <DrawerPrimitive.SwipeArea data-slot="drawer-swipe-area" {...props} />;
}

function DrawerContent(props: DrawerPrimitive.Content.Props) {
  return <DrawerPrimitive.Content data-slot="drawer-content" {...props} />;
}

function DrawerBackdrop({ className, ...props }: DrawerPrimitive.Backdrop.Props) {
  return (
    <DrawerPrimitive.Backdrop
      className={cn(
        "fixed inset-0 z-50 bg-black/32 backdrop-blur-sm [--backdrop-opacity:1] opacity-[calc(var(--backdrop-opacity)*(1-var(--drawer-swipe-progress,0)))] transition-opacity duration-[calc(var(--duration-slow)*var(--drawer-swipe-strength,1))] ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-[calc(var(--duration-fast)*var(--drawer-swipe-strength,1))] data-ending-style:ease-in data-swiping:duration-0",
        className,
      )}
      data-slot="drawer-backdrop"
      {...props}
    />
  );
}

function DrawerViewport({
  className,
  side: sideProp,
  ...props
}: DrawerPrimitive.Viewport.Props & {
  side?: DrawerSide;
}) {
  const { side: contextSide } = React.use(DrawerStyleContext);
  const side = sideProp ?? contextSide;

  return (
    <DrawerPrimitive.Viewport
      className={cn(
        "fixed inset-0 z-50 flex",
        side === "bottom" && "items-end justify-center pt-12",
        side === "left" && "justify-start",
        side === "right" && "justify-end",
        className,
      )}
      data-slot="drawer-viewport"
      {...props}
    />
  );
}

function DrawerHandle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      aria-hidden="true"
      className={cn("flex shrink-0 justify-center pt-2.5 pb-1.5", className)}
      data-slot="drawer-handle"
      {...props}
    >
      <div className="h-1 w-9 rounded-full bg-border-strong/80" />
    </div>
  );
}

function DrawerPopup({
  className,
  children,
  showCloseButton = false,
  showHandle,
  keepMounted = false,
  side: sideProp,
  ...props
}: DrawerPrimitive.Popup.Props & {
  showCloseButton?: boolean;
  showHandle?: boolean;
  keepMounted?: boolean;
  side?: DrawerSide;
}) {
  const uiLocale = useUiLocale();
  const { side: contextSide } = React.use(DrawerStyleContext);
  const side = sideProp ?? contextSide;
  const renderHandle = showHandle ?? side === "bottom";

  return (
    <DrawerPortal keepMounted={keepMounted}>
      <DrawerBackdrop />
      <DrawerViewport side={side}>
        <DrawerPrimitive.Popup
          className={cn(
            "relative flex max-h-full min-h-0 w-full min-w-0 flex-col bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-lg/5 outline-none transition-[opacity,transform] will-change-transform duration-[calc(var(--duration-slow)*var(--drawer-swipe-strength,1))] ease-[cubic-bezier(0.32,0.72,0,1)] data-ending-style:duration-[calc(var(--duration-fast)*var(--drawer-swipe-strength,1))] data-ending-style:ease-in data-swiping:transition-none data-starting-style:opacity-0 data-ending-style:opacity-0 before:pointer-events-none before:absolute before:inset-0 before:shadow-[0_1px_--theme(--color-black/4%)] max-sm:before:hidden dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
            side === "bottom" &&
              "max-h-[90dvh] rounded-t-2xl border-t border-border [transform:translateY(calc(var(--drawer-snap-point-offset,0px)+var(--drawer-swipe-movement-y,0px)))] data-starting-style:[transform:translateY(100%)] data-ending-style:[transform:translateY(100%)]",
            side === "left" &&
              "h-full w-[calc(100%-(--spacing(12)))] max-w-md border-e [transform:translateX(var(--drawer-swipe-movement-x,0px))] data-starting-style:[transform:translateX(-100%)] data-ending-style:[transform:translateX(-100%)]",
            side === "right" &&
              "h-full w-[calc(100%-(--spacing(12)))] max-w-md border-s [transform:translateX(var(--drawer-swipe-movement-x,0px))] data-starting-style:[transform:translateX(100%)] data-ending-style:[transform:translateX(100%)]",
            className,
          )}
          data-slot="drawer-popup"
          {...props}
        >
          {renderHandle ? <DrawerHandle /> : null}
          {children}
          {showCloseButton && (
            <DrawerPrimitive.Close
              aria-label={uiText("Close", undefined, undefined, uiLocale)}
              className="absolute end-2 top-2"
              render={<Button size="icon" variant="ghost" />}
            >
              <XIcon />
            </DrawerPrimitive.Close>
          )}
        </DrawerPrimitive.Popup>
      </DrawerViewport>
    </DrawerPortal>
  );
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-1.5 px-5 pt-2 pb-3", className)}
      data-slot="drawer-header"
      {...props}
    />
  );
}

function DrawerFooter({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & {
  variant?: "default" | "bare";
}) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 px-5 sm:flex-row sm:justify-end",
        variant === "default" && "border-t bg-muted/72 py-3.5",
        variant === "bare" && "pt-3 pb-5",
        className,
      )}
      data-slot="drawer-footer"
      {...props}
    />
  );
}

function DrawerTitle({ className, ...props }: DrawerPrimitive.Title.Props) {
  return (
    <DrawerPrimitive.Title
      className={cn("font-heading font-semibold text-lg leading-none", className)}
      data-slot="drawer-title"
      {...props}
    />
  );
}

function DrawerDescription({ className, ...props }: DrawerPrimitive.Description.Props) {
  return (
    <DrawerPrimitive.Description
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="drawer-description"
      {...props}
    />
  );
}

function DrawerPanel({
  className,
  scrollFade = true,
  ...props
}: React.ComponentProps<"div"> & { scrollFade?: boolean }) {
  return (
    <ScrollArea scrollFade={scrollFade}>
      <div className={cn("px-5 pb-5", className)} data-slot="drawer-panel" {...props} />
    </ScrollArea>
  );
}

export {
  Drawer,
  DrawerTrigger,
  DrawerPortal,
  DrawerBackdrop,
  DrawerBackdrop as DrawerOverlay,
  DrawerViewport,
  DrawerPopup,
  DrawerPopup as DrawerContentFrame,
  DrawerContent,
  DrawerHandle,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
  DrawerPanel,
  DrawerClose,
  DrawerSwipeArea,
};
