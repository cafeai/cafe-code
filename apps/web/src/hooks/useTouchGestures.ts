import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type * as React from "react";
import { triggerHaptic } from "../lib/haptics";

const SWIPE_YIELD_SELECTOR = [
  '[data-cafe-swipe-ignore="true"]',
  "[data-base-ui-swipe-ignore]",
  "[data-swipe-ignore]",
  "iframe",
  "canvas",
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[role="slider"]',
  '[data-slot="segmented-control"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-slot="drawer-popup"]',
  '[data-slot="sheet-popup"]',
  '[data-slot="popover-popup"]',
  '[data-slot="menu-popup"]',
].join(",");

export interface HorizontalScrollCapableElement {
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly scrollLeft: number;
  readonly parentElement?: HorizontalScrollCapableElement | null;
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  matches?(selector: string): boolean;
  closest?(selector: string): unknown;
}

function hasHorizontalScrollOverflowStyle(element: HorizontalScrollCapableElement): boolean {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return true;
  }
  if (typeof Element !== "undefined" && element instanceof Element) {
    const overflowX = window.getComputedStyle(element).overflowX;
    return overflowX === "auto" || overflowX === "scroll" || overflowX === "overlay";
  }
  return true;
}

/**
 * Determine whether a horizontal touch swipe originating at `target` must yield
 * to a native interactive control, active text selection, open modal/drawer, or
 * a horizontally scrollable descendant with remaining scroll room in `deltaX`.
 */
export function shouldYieldHorizontalSwipe(
  target: EventTarget | HorizontalScrollCapableElement | null,
  deltaX: number,
  options?: { readonly allowInsideDialogOrDrawer?: boolean },
): boolean {
  if (typeof window !== "undefined" && typeof window.getSelection === "function") {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      return true;
    }
  }

  let element: HorizontalScrollCapableElement | null = null;
  if (target && typeof target === "object") {
    if ("tagName" in target || "matches" in target || "scrollWidth" in target) {
      element = target as unknown as HorizontalScrollCapableElement;
    } else if ("parentElement" in target) {
      element = (target as { parentElement: HorizontalScrollCapableElement | null }).parentElement;
    }
  }

  if (!element) {
    return false;
  }

  if (typeof element.closest === "function") {
    const yieldSelector = options?.allowInsideDialogOrDrawer
      ? [
          '[data-cafe-swipe-ignore="true"]',
          "[data-base-ui-swipe-ignore]",
          "[data-swipe-ignore]",
          "iframe",
          "canvas",
          "input",
          "textarea",
          "select",
          '[contenteditable="true"]',
          '[role="slider"]',
          '[data-slot="segmented-control"]',
        ].join(",")
      : SWIPE_YIELD_SELECTOR;
    if (element.closest(yieldSelector)) {
      return true;
    }
  }

  let current: HorizontalScrollCapableElement | null = element;
  while (current) {
    if (current.isContentEditable) {
      return true;
    }
    if (
      typeof current.matches === "function" &&
      current.matches(
        options?.allowInsideDialogOrDrawer ? "input,textarea,select" : SWIPE_YIELD_SELECTOR,
      )
    ) {
      return true;
    }
    if (
      current.scrollWidth > current.clientWidth + 1 &&
      hasHorizontalScrollOverflowStyle(current)
    ) {
      if (deltaX > 0 && current.scrollLeft > 0) {
        return true;
      }
      if (deltaX < 0 && current.scrollLeft + current.clientWidth < current.scrollWidth - 1) {
        return true;
      }
    }
    current = current.parentElement ?? null;
  }

  return false;
}

export function classifyHorizontalSwipeCommit(input: {
  readonly dx: number;
  readonly dy: number;
  readonly durationMs: number;
  readonly minDistance?: number;
  readonly minVelocity?: number;
}): "left" | "right" | null {
  const minDistance = input.minDistance ?? 56;
  const minVelocity = input.minVelocity ?? 0.45;
  const absX = Math.abs(input.dx);
  const absY = Math.abs(input.dy);
  if (absX <= absY * 1.2) {
    return null;
  }
  const safeDuration = Math.max(1, input.durationMs);
  const velocity = absX / safeDuration;
  const committed = absX >= minDistance || (absX >= 28 && velocity >= minVelocity);
  if (!committed) {
    return null;
  }
  return input.dx > 0 ? "right" : "left";
}

export function computePinchZoom(input: {
  readonly startDistance: number;
  readonly currentDistance: number;
  readonly startScale: number;
  readonly minScale: number;
  readonly maxScale: number;
}): number {
  if (
    !Number.isFinite(input.startDistance) ||
    !Number.isFinite(input.currentDistance) ||
    input.startDistance <= 0 ||
    input.currentDistance <= 0
  ) {
    return input.startScale;
  }
  const next = input.startScale * (input.currentDistance / input.startDistance);
  return Math.min(input.maxScale, Math.max(input.minScale, next));
}

export interface HorizontalCanvasSwipeHandlers {
  readonly onTouchStart: React.TouchEventHandler<HTMLElement>;
  readonly onTouchMove: React.TouchEventHandler<HTMLElement>;
  readonly onTouchEnd: React.TouchEventHandler<HTMLElement>;
  readonly onTouchCancel: React.TouchEventHandler<HTMLElement>;
}

export function useHorizontalCanvasSwipe(options: {
  readonly enabled: boolean;
  readonly onSwipeLeft?: () => void;
  readonly onSwipeRight?: () => void;
  readonly onProgress?: (dx: number) => void;
  readonly thresholdPx?: number;
  readonly allowInsideDialogOrDrawer?: boolean;
}): HorizontalCanvasSwipeHandlers {
  const thresholdPx = options.thresholdPx ?? 56;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const gestureRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    target: EventTarget | null;
    status: "pending" | "locked" | "rejected";
    thresholdHapticFired: boolean;
  } | null>(null);

  const reset = useCallback(() => {
    if (gestureRef.current?.status === "locked") {
      optionsRef.current.onProgress?.(0);
    }
    gestureRef.current = null;
  }, []);

  const onTouchStart = useCallback<React.TouchEventHandler<HTMLElement>>((event) => {
    if (!optionsRef.current.enabled || event.touches.length !== 1) {
      gestureRef.current = null;
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) return;
    gestureRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      startTime: Date.now(),
      target: event.target,
      status: "pending",
      thresholdHapticFired: false,
    };
  }, []);

  const onTouchMove = useCallback<React.TouchEventHandler<HTMLElement>>(
    (event) => {
      const gesture = gestureRef.current;
      if (!gesture || !optionsRef.current.enabled) return;
      if (event.touches.length !== 1) {
        reset();
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      if (gesture.status === "rejected") {
        return;
      }

      if (gesture.status === "pending") {
        if (absX < 14 && absY < 14) {
          return;
        }
        const hasDirectionHandler =
          (dx > 0 && Boolean(optionsRef.current.onSwipeRight)) ||
          (dx < 0 && Boolean(optionsRef.current.onSwipeLeft));
        if (
          absX > absY * 1.4 &&
          hasDirectionHandler &&
          !shouldYieldHorizontalSwipe(gesture.target, dx, {
            ...(optionsRef.current.allowInsideDialogOrDrawer !== undefined
              ? { allowInsideDialogOrDrawer: optionsRef.current.allowInsideDialogOrDrawer }
              : {}),
          })
        ) {
          gesture.status = "locked";
        } else {
          gesture.status = "rejected";
          return;
        }
      }

      optionsRef.current.onProgress?.(dx);
      if (!gesture.thresholdHapticFired && absX >= thresholdPx) {
        gesture.thresholdHapticFired = true;
        triggerHaptic("tick");
      }
    },
    [reset, thresholdPx],
  );

  const onTouchEnd = useCallback<React.TouchEventHandler<HTMLElement>>(
    (event) => {
      const gesture = gestureRef.current;
      if (!gesture) return;
      const touch = event.changedTouches.item(0);
      const wasLocked = gesture.status === "locked";
      reset();
      if (!wasLocked || !touch || !optionsRef.current.enabled) return;

      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      const direction = classifyHorizontalSwipeCommit({
        dx,
        dy,
        durationMs: Date.now() - gesture.startTime,
        minDistance: thresholdPx,
      });
      if (direction === "right") {
        optionsRef.current.onSwipeRight?.();
      } else if (direction === "left") {
        optionsRef.current.onSwipeLeft?.();
      }
    },
    [reset, thresholdPx],
  );

  const onTouchCancel = useCallback<React.TouchEventHandler<HTMLElement>>(() => {
    reset();
  }, [reset]);

  return {
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
  };
}

export interface LongPressHandlers {
  readonly onTouchStart: React.TouchEventHandler<HTMLElement>;
  readonly onTouchMove: React.TouchEventHandler<HTMLElement>;
  readonly onTouchEnd: React.TouchEventHandler<HTMLElement>;
  readonly onTouchCancel: React.TouchEventHandler<HTMLElement>;
  readonly onClickCapture: React.MouseEventHandler<HTMLElement>;
}

export function useLongPress(options: {
  readonly enabled: boolean;
  readonly delayMs?: number;
  readonly onLongPress: (position: { x: number; y: number }) => void;
}): LongPressHandlers {
  const delayMs = options.delayMs ?? 450;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const timerRef = useRef<number | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const triggeredRef = useRef(false);
  const suppressResetTimerRef = useRef<number | null>(null);

  const clearPressTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPressTimer();
      if (suppressResetTimerRef.current !== null) {
        window.clearTimeout(suppressResetTimerRef.current);
      }
    };
  }, [clearPressTimer]);

  const onTouchStart = useCallback<React.TouchEventHandler<HTMLElement>>(
    (event) => {
      triggeredRef.current = false;
      clearPressTimer();
      if (!optionsRef.current.enabled || event.touches.length !== 1) {
        startPosRef.current = null;
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      const pos = { x: touch.clientX, y: touch.clientY };
      startPosRef.current = pos;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        startPosRef.current = null;
        triggeredRef.current = true;
        triggerHaptic("longPress");
        optionsRef.current.onLongPress(pos);
        if (suppressResetTimerRef.current !== null) {
          window.clearTimeout(suppressResetTimerRef.current);
        }
        suppressResetTimerRef.current = window.setTimeout(() => {
          triggeredRef.current = false;
          suppressResetTimerRef.current = null;
        }, 450);
      }, delayMs);
    },
    [clearPressTimer, delayMs],
  );

  const onTouchMove = useCallback<React.TouchEventHandler<HTMLElement>>(
    (event) => {
      const start = startPosRef.current;
      if (!start) return;
      if (event.touches.length !== 1) {
        startPosRef.current = null;
        clearPressTimer();
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) {
        startPosRef.current = null;
        clearPressTimer();
      }
    },
    [clearPressTimer],
  );

  const onTouchEnd = useCallback<React.TouchEventHandler<HTMLElement>>(() => {
    startPosRef.current = null;
    clearPressTimer();
  }, [clearPressTimer]);

  const onTouchCancel = useCallback<React.TouchEventHandler<HTMLElement>>(() => {
    startPosRef.current = null;
    triggeredRef.current = false;
    clearPressTimer();
  }, [clearPressTimer]);

  const onClickCapture = useCallback<React.MouseEventHandler<HTMLElement>>((event) => {
    if (!triggeredRef.current) return;
    triggeredRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return {
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
    onClickCapture,
  };
}

export function usePinchAndDoubleTapZoom(options: {
  readonly enabled?: boolean;
  readonly viewportRef: RefObject<HTMLElement | null>;
  readonly getScale: () => number;
  readonly minScale: number;
  readonly maxScale: number;
  readonly onZoom: (nextScale: number, point: { x: number; y: number }) => void;
  readonly onDoubleTap: (point: { x: number; y: number }) => void;
}): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (options.enabled === false) return;
    const viewport = options.viewportRef.current;
    if (!viewport) return;

    let pinchState: {
      startDistance: number;
      startScale: number;
    } | null = null;
    let tapStart: { x: number; y: number; time: number; moved: boolean } | null = null;
    let lastTap: { x: number; y: number; time: number } | null = null;

    const getMidpoint = (t1: Touch, t2: Touch) => {
      const bounds = viewport.getBoundingClientRect();
      return {
        x: (t1.clientX + t2.clientX) / 2 - bounds.left - viewport.clientLeft,
        y: (t1.clientY + t2.clientY) / 2 - bounds.top - viewport.clientTop,
      };
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        tapStart = null;
        const t1 = event.touches.item(0);
        const t2 = event.touches.item(1);
        if (!t1 || !t2) return;
        const distance = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        if (distance > 0) {
          pinchState = {
            startDistance: distance,
            startScale: optionsRef.current.getScale(),
          };
        }
        return;
      }
      pinchState = null;
      if (event.touches.length === 1) {
        const touch = event.touches.item(0);
        if (!touch) return;
        tapStart = {
          x: touch.clientX,
          y: touch.clientY,
          time: Date.now(),
          moved: false,
        };
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (pinchState && event.touches.length === 2) {
        if (event.cancelable) {
          event.preventDefault();
        }
        const t1 = event.touches.item(0);
        const t2 = event.touches.item(1);
        if (!t1 || !t2) return;
        const currentDistance = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        const nextScale = computePinchZoom({
          startDistance: pinchState.startDistance,
          currentDistance,
          startScale: pinchState.startScale,
          minScale: optionsRef.current.minScale,
          maxScale: optionsRef.current.maxScale,
        });
        optionsRef.current.onZoom(nextScale, getMidpoint(t1, t2));
        return;
      }

      if (tapStart && event.touches.length === 1) {
        const touch = event.touches.item(0);
        if (touch && Math.hypot(touch.clientX - tapStart.x, touch.clientY - tapStart.y) > 12) {
          tapStart.moved = true;
        }
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinchState = null;
      }
      if (event.touches.length === 0 && tapStart) {
        const now = Date.now();
        const elapsed = now - tapStart.time;
        const endedTouch = event.changedTouches.item(0);
        if (!tapStart.moved && elapsed < 260 && endedTouch) {
          const point = { x: endedTouch.clientX, y: endedTouch.clientY };
          if (
            lastTap &&
            now - lastTap.time < 300 &&
            Math.hypot(point.x - lastTap.x, point.y - lastTap.y) < 24
          ) {
            lastTap = null;
            if (event.cancelable) {
              event.preventDefault();
            }
            const bounds = viewport.getBoundingClientRect();
            optionsRef.current.onDoubleTap({
              x: point.x - bounds.left - viewport.clientLeft,
              y: point.y - bounds.top - viewport.clientTop,
            });
          } else {
            lastTap = { x: point.x, y: point.y, time: now };
          }
        } else {
          lastTap = null;
        }
        tapStart = null;
      }
    };

    const onTouchCancel = () => {
      pinchState = null;
      tapStart = null;
    };

    viewport.addEventListener("touchstart", onTouchStart, { passive: true });
    viewport.addEventListener("touchmove", onTouchMove, { passive: false });
    viewport.addEventListener("touchend", onTouchEnd, { passive: false });
    viewport.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      viewport.removeEventListener("touchstart", onTouchStart);
      viewport.removeEventListener("touchmove", onTouchMove);
      viewport.removeEventListener("touchend", onTouchEnd);
      viewport.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [options.enabled, options.viewportRef]);
}

export function usePullToRefresh(options: {
  readonly enabled?: boolean;
  readonly scrollerRef: RefObject<HTMLElement | null>;
  readonly onRefresh: () => void | Promise<unknown>;
  readonly thresholdPx?: number;
}): {
  readonly pullDistance: number;
  readonly armed: boolean;
  readonly refreshing: boolean;
} {
  const thresholdPx = options.thresholdPx ?? 64;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [pullDistance, setPullDistance] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const pullDistanceRef = useRef(0);
  const armedRef = useRef(false);

  useEffect(() => {
    if (options.enabled === false) {
      setPullDistance(0);
      return;
    }
    const scroller = options.scrollerRef.current;
    if (!scroller) return;

    let startPos: { x: number; y: number } | null = null;
    let active = false;

    const onTouchStart = (event: TouchEvent) => {
      if (refreshingRef.current || event.touches.length !== 1 || scroller.scrollTop > 0) {
        startPos = null;
        active = false;
        return;
      }
      const touch = event.touches.item(0);
      if (!touch) return;
      startPos = { x: touch.clientX, y: touch.clientY };
      active = false;
      armedRef.current = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!startPos || refreshingRef.current || event.touches.length !== 1) return;
      const touch = event.touches.item(0);
      if (!touch) return;
      const dx = touch.clientX - startPos.x;
      const dy = touch.clientY - startPos.y;
      if (!active) {
        if (dy > 8 && dy > Math.abs(dx) * 1.4 && scroller.scrollTop <= 0) {
          active = true;
        } else if (Math.abs(dx) > 10 || dy < -4) {
          startPos = null;
          return;
        } else {
          return;
        }
      }
      const damped = Math.min(100, Math.max(0, dy * 0.45));
      pullDistanceRef.current = damped;
      setPullDistance(damped);
      const nextArmed = damped >= thresholdPx;
      if (nextArmed && !armedRef.current) {
        armedRef.current = true;
        triggerHaptic("gestureThreshold");
      } else if (!nextArmed) {
        armedRef.current = false;
      }
    };

    const finishPull = () => {
      if (!active) {
        startPos = null;
        return;
      }
      const shouldRefresh = pullDistanceRef.current >= thresholdPx && !refreshingRef.current;
      startPos = null;
      active = false;
      armedRef.current = false;
      pullDistanceRef.current = 0;
      setPullDistance(0);
      if (shouldRefresh) {
        const result = optionsRef.current.onRefresh();
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          refreshingRef.current = true;
          setRefreshing(true);
          Promise.resolve(result).finally(() => {
            refreshingRef.current = false;
            setRefreshing(false);
          });
        }
      }
    };

    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("touchend", finishPull, { passive: true });
    scroller.addEventListener("touchcancel", finishPull, { passive: true });
    return () => {
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", finishPull);
      scroller.removeEventListener("touchcancel", finishPull);
    };
  }, [options.enabled, options.scrollerRef, thresholdPx]);

  return {
    pullDistance,
    armed: pullDistance >= thresholdPx,
    refreshing,
  };
}
