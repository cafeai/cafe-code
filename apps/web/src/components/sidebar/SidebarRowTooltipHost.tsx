import { createContext, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Tooltip, TooltipPopup } from "../ui/tooltip";

const TOOLTIP_OPEN_DELAY_MS = 400;
const TOOLTIP_WARM_TIMEOUT_MS = 400;
const TOOLTIP_SELECTOR = "[data-sidebar-tooltip]";

interface ActiveSidebarTooltip {
  readonly anchor: HTMLElement;
  readonly text: string;
  readonly multiline: boolean;
}

/**
 * Lets standalone sidebar tests/mounts know whether an outer
 * {@link SidebarRowTooltipHost} is already active so rows still get tooltips
 * without mounting nested tooltip hosts.
 */
export const SidebarRowTooltipHostContext = createContext(false);

function readTooltipTarget(element: HTMLElement): ActiveSidebarTooltip | null {
  const text = element.getAttribute("data-sidebar-tooltip");
  if (!text) return null;
  return {
    anchor: element,
    text,
    multiline: element.getAttribute("data-sidebar-tooltip-multiline") === "true",
  };
}

function findTooltipTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>(TOOLTIP_SELECTOR);
}

/**
 * Single delegated Base UI `<Tooltip>` host for sidebar rows.
 *
 * Mounting one `<Tooltip>` per row across large projects creates hundreds of
 * React/Floating-UI roots and layout effects. Rows instead annotate native
 * elements with `data-sidebar-tooltip`, and this host drives one floating popup
 * against whichever element is hovered or keyboard-focused.
 */
export function SidebarRowTooltipHost({ children }: { children: ReactNode }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const currentAnchorRef = useRef<HTMLElement | null>(null);
  const lastClosedAtRef = useRef<number>(Number.NEGATIVE_INFINITY);
  const isOpenRef = useRef(false);
  const openSourceRef = useRef<"pointer" | "focus" | null>(null);
  const [active, setActive] = useState<ActiveSidebarTooltip | null>(null);

  const clearPendingTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const closeTooltip = useCallback(
    (recordWarmClose: boolean) => {
      clearPendingTimer();
      currentAnchorRef.current = null;
      openSourceRef.current = null;
      if (isOpenRef.current) {
        if (recordWarmClose) {
          lastClosedAtRef.current = performance.now();
        }
        isOpenRef.current = false;
      }
      setActive((current) => (current === null ? current : null));
    },
    [clearPendingTimer],
  );

  const openTooltip = useCallback(
    (next: ActiveSidebarTooltip, source: "pointer" | "focus") => {
      clearPendingTimer();
      currentAnchorRef.current = next.anchor;
      openSourceRef.current = source;
      isOpenRef.current = true;
      setActive((current) => {
        if (
          current &&
          current.anchor === next.anchor &&
          current.text === next.text &&
          current.multiline === next.multiline
        ) {
          return current;
        }
        return next;
      });
    },
    [clearPendingTimer],
  );

  const handlePointerOverCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "touch") return;
      const host = hostRef.current;
      const target = findTooltipTarget(event.target);
      if (!target || (host && !host.contains(target))) {
        if (openSourceRef.current !== "focus") {
          closeTooltip(true);
        }
        return;
      }

      const next = readTooltipTarget(target);
      if (!next) {
        if (openSourceRef.current !== "focus") {
          closeTooltip(true);
        }
        return;
      }

      if (currentAnchorRef.current === target) {
        if (isOpenRef.current) {
          openTooltip(next, "pointer");
        }
        return;
      }

      clearPendingTimer();
      currentAnchorRef.current = target;
      const withinWarmWindow =
        isOpenRef.current || performance.now() - lastClosedAtRef.current <= TOOLTIP_WARM_TIMEOUT_MS;
      if (withinWarmWindow) {
        openTooltip(next, "pointer");
        return;
      }

      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        if (!target.isConnected || currentAnchorRef.current !== target) return;
        const latest = readTooltipTarget(target);
        if (!latest) return;
        openTooltip(latest, "pointer");
      }, TOOLTIP_OPEN_DELAY_MS);
    },
    [clearPendingTimer, closeTooltip, openTooltip],
  );

  const handlePointerOutCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "touch") return;
      if (openSourceRef.current === "focus") return;
      const anchor = currentAnchorRef.current;
      if (!anchor) return;
      const related = findTooltipTarget(event.relatedTarget);
      if (related === anchor) {
        return;
      }
      closeTooltip(true);
    },
    [closeTooltip],
  );

  const handleFocusCapture = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      const target = findTooltipTarget(event.target);
      if (!target) return;
      const focusedElement = event.target instanceof HTMLElement ? event.target : null;
      if (!target.matches(":focus-visible") && !focusedElement?.matches(":focus-visible")) {
        return;
      }
      const next = readTooltipTarget(target);
      if (!next) return;
      openTooltip(next, "focus");
    },
    [openTooltip],
  );

  const handleBlurCapture = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      const anchor = currentAnchorRef.current;
      if (!anchor) return;
      if (findTooltipTarget(event.target) !== anchor) return;
      if (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) {
        return;
      }
      closeTooltip(false);
    },
    [closeTooltip],
  );

  const handlePointerDownCapture = useCallback(() => {
    closeTooltip(false);
  }, [closeTooltip]);

  const handleKeyDownCapture = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        closeTooltip(false);
      }
    },
    [closeTooltip],
  );

  useEffect(() => {
    return () => {
      clearPendingTimer();
    };
  }, [clearPendingTimer]);

  // Attach scroll and disconnect listeners only while a tooltip is open so
  // large lists carry zero extra observers at rest.
  useEffect(() => {
    if (!active) return;

    const handleScroll = () => {
      closeTooltip(false);
    };
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });

    const host = hostRef.current;
    let observer: MutationObserver | null = null;
    if (host) {
      observer = new MutationObserver(() => {
        if (!active.anchor.isConnected) {
          closeTooltip(false);
        }
      });
      observer.observe(host, { childList: true, subtree: true });
    }

    return () => {
      window.removeEventListener("scroll", handleScroll, { capture: true });
      observer?.disconnect();
    };
  }, [active, closeTooltip]);

  return (
    <SidebarRowTooltipHostContext.Provider value={true}>
      <div
        ref={hostRef}
        className="contents"
        onPointerOverCapture={handlePointerOverCapture}
        onPointerOutCapture={handlePointerOutCapture}
        onFocusCapture={handleFocusCapture}
        onBlurCapture={handleBlurCapture}
        onPointerDownCapture={handlePointerDownCapture}
        onKeyDownCapture={handleKeyDownCapture}
      >
        {children}
      </div>
      <Tooltip
        open={active !== null}
        disableHoverablePopup
        onOpenChange={(open) => {
          if (!open) {
            closeTooltip(false);
          }
        }}
      >
        {active ? (
          <TooltipPopup
            anchor={active.anchor}
            side="top"
            className={active.multiline ? "max-w-80 whitespace-normal leading-tight" : undefined}
          >
            {active.text}
          </TooltipPopup>
        ) : null}
      </Tooltip>
    </SidebarRowTooltipHostContext.Provider>
  );
}
