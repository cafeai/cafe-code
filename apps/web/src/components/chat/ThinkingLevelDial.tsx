import type { BaseUIEvent } from "@base-ui/react/types";
import {
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import {
  abandonDialScroll,
  DIAL_SCROLL_QUIET_MS,
  dialDisplayPosition,
  dialLevelIndex,
  dialRestingLevel,
  type DialScroll,
  scrollDial,
  type ThinkingLevelControl,
  turnDialByDrag,
} from "./thinkingLevelDial.logic";

/** A level the dial is turning to but has not saved yet. */
interface DialTurn {
  readonly button: HTMLButtonElement;
  readonly ownerKey: string;
  readonly level: number;
}

/** Movement that still counts as a click rather than a drag. */
const MOUSE_CLICK_SLOP_PIXELS = 4;
const TOUCH_CLICK_SLOP_PIXELS = 8;
/** A browser can deliver a touch click slightly after the drag's pointerup. */
const DRAG_CLICK_WINDOW_MS = 300;
/** Just over --duration-slow, which eases the dial into place. */
const DIAL_SETTLE_MS = 240;

/** Turns the dial without rendering. CSS lets this override the saved level. */
function showTurn(
  button: HTMLButtonElement,
  position: number,
  turning: "wheel" | "drag" | "settling",
) {
  button.style.setProperty("--thinking-dial-turned", String(position));
  button.setAttribute("data-dial-turning", turning);
}

/**
 * Props that make a menu trigger turn like a dial. Scrolling or dragging
 * vertically changes the level; a press without a drag still opens the menu.
 *
 * A gesture sends an event every few milliseconds, while saving a level renders
 * the whole chat. The dial therefore turns outside React and saves once it has
 * stopped, or as soon as a key or button is pressed: whatever that press does,
 * such as sending the message, must use the level the dial shows.
 */
export function useThinkingLevelDial(input: {
  readonly control: ThinkingLevelControl | null;
  readonly menuOpen: boolean;
  /** Base UI menus open on mousedown, before a drag can be told from a click. */
  readonly opensOnMouseDown: boolean;
}) {
  const { control, menuOpen, opensOnMouseDown } = input;
  const enabled = control !== null && !menuOpen;
  const ownerKey = control?.ownerKey;
  // State rather than a ref: a menu and a touch drawer mount different buttons.
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const turnRef = useRef<DialTurn | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scrollRef = useRef<DialScroll | null>(null);
  const pressRef = useRef<{
    readonly pointerId: number;
    readonly ownerKey: string;
    readonly startLevel: number;
    startY: number;
    dragging: boolean;
  } | null>(null);
  const draggedAtRef = useRef(Number.NEGATIVE_INFINITY);
  // A turn outlives the render it began in, so it is saved through the newest.
  const controlRef = useRef(control);
  useLayoutEffect(() => {
    controlRef.current = control;
  });

  const currentIndex = control?.levels.findIndex((level) => level.id === control.value) ?? 0;

  const save = useCallback(() => {
    clearTimeout(timerRef.current);
    const turn = turnRef.current;
    if (!turn) return;
    turnRef.current = null;
    const latest = controlRef.current;
    const level = latest?.ownerKey === turn.ownerKey ? latest.levels[turn.level] : undefined;
    if (level && level.id !== latest?.value) latest?.onChange(level.id);
    turn.button.style.removeProperty("--thinking-dial-turned");
    turn.button.removeAttribute("data-dial-turning");
  }, []);

  // Rendered at once, so the dial never shows the old level again in between
  // and the listeners after this one already see the new level.
  const saveNow = useCallback(() => {
    if (turnRef.current) flushSync(save);
  }, [save]);

  const settle = () => {
    const turn = turnRef.current;
    if (!turn) return;
    clearTimeout(timerRef.current);
    showTurn(turn.button, turn.level, "settling");
    timerRef.current = setTimeout(saveNow, DIAL_SETTLE_MS);
  };

  const handleWheel = useEffectEvent((event: WheelEvent) => {
    // Leave pinch zoom and the toolbar's own horizontal scrolling alone.
    if (!control || event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    const count = control.levels.length;
    const wasMomentum = scrollRef.current?.momentum != null;
    const scroll = scrollDial(scrollRef.current, event, {
      level: turnRef.current?.level ?? currentIndex,
      count,
    });
    if (menuOpen || pressRef.current) {
      scrollRef.current = abandonDialScroll(scroll);
      return;
    }
    scrollRef.current = scroll;
    if (scroll.momentum && wasMomentum) return;
    const button = event.currentTarget as HTMLButtonElement;
    turnRef.current = {
      button,
      ownerKey: control.ownerKey,
      level: dialRestingLevel(scroll, count),
    };
    if (scroll.momentum || scroll.notches) {
      settle();
      return;
    }
    showTurn(button, dialDisplayPosition(scroll.position, count), "wheel");
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(settle, DIAL_SCROLL_QUIET_MS);
  });

  useEffect(() => {
    if (!trigger || ownerKey === undefined) return;
    // React's wheel listener is passive and cannot stop the page scrolling.
    const onWheel = (event: WheelEvent) => handleWheel(event);
    trigger.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", saveNow, true);
    window.addEventListener("pointerdown", saveNow, true);
    return () => {
      trigger.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", saveNow, true);
      window.removeEventListener("pointerdown", saveNow, true);
      save();
      // The same button can go on to show another chat's level.
      // Capture may end after this button loses its dial altogether.
      // Don't leave that old press blocking the replacement's wheel.
      pressRef.current = null;
      if (scrollRef.current) scrollRef.current = abandonDialScroll(scrollRef.current);
    };
  }, [trigger, ownerKey, save, saveNow]);

  const endPress = (event: PointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    pressRef.current = null;
    if (press.dragging) {
      draggedAtRef.current = event.timeStamp;
      settle();
    }
  };

  // Always attached, so a gesture ends cleanly even if the levels go away.
  return {
    ref: setTrigger,
    "data-thinking-dial-trigger": enabled ? "" : undefined,
    onPointerDown: (event: BaseUIEvent<PointerEvent<HTMLButtonElement>>) => {
      if (!enabled || event.button !== 0 || !event.isPrimary) return;
      // Base UI ignores the click that follows a press it has already
      // seen. Hiding this press makes that click open the menu instead.
      if (opensOnMouseDown) event.preventBaseUIHandler();
      // Keep receiving moves once the pointer leaves this small button.
      event.currentTarget.setPointerCapture(event.pointerId);
      pressRef.current = {
        pointerId: event.pointerId,
        ownerKey: control.ownerKey,
        startLevel: currentIndex,
        startY: event.clientY,
        dragging: false,
      };
    },
    onMouseDown: (event: BaseUIEvent<MouseEvent<HTMLButtonElement>>) => {
      if (!pressRef.current) return;
      // The message box keeps focus while the level is adjusted. When the
      // menu does open, it takes focus and later returns it to the button.
      event.preventDefault();
      if (opensOnMouseDown) event.preventBaseUIHandler();
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const press = pressRef.current;
      // A refresh can replace the account or its offered stops while this
      // same DOM button still holds capture. Never resume that old gesture.
      if (
        !control ||
        !press ||
        press.pointerId !== event.pointerId ||
        press.ownerKey !== control.ownerKey
      )
        return;
      // The release happened where the browser could not report it.
      if ((event.buttons & 1) === 0) {
        endPress(event);
        return;
      }
      if (!press.dragging) {
        const slop =
          event.pointerType === "touch" ? TOUCH_CLICK_SLOP_PIXELS : MOUSE_CLICK_SLOP_PIXELS;
        const travel = event.clientY - press.startY;
        if (Math.abs(travel) < slop) return;
        press.dragging = true;
        // Discard only the slop, so the dial starts from rest without losing
        // the rest of a fast swipe that arrived as one event.
        press.startY += Math.sign(travel) * slop;
      }
      const count = control.levels.length;
      const position = turnDialByDrag(press.startLevel, press.startY - event.clientY);
      turnRef.current = {
        button: event.currentTarget,
        ownerKey: control.ownerKey,
        level: dialLevelIndex(position, count),
      };
      showTurn(event.currentTarget, dialDisplayPosition(position, count), "drag");
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
      const press = pressRef.current;
      if (press && press.pointerId === event.pointerId && !press.dragging) {
        // Capture sends the click here even after sliding off sideways.
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right) {
          draggedAtRef.current = event.timeStamp;
        }
      }
      endPress(event);
    },
    onPointerCancel: endPress,
    onLostPointerCapture: endPress,
    onClick: (event: BaseUIEvent<MouseEvent<HTMLButtonElement>>) => {
      // A keyboard click has no preceding drag, whatever its timing.
      const endedDrag =
        event.detail > 0 && event.timeStamp - draggedAtRef.current < DRAG_CLICK_WINDOW_MS;
      draggedAtRef.current = Number.NEGATIVE_INFINITY;
      if (endedDrag) event.preventBaseUIHandler();
    },
  };
}

/**
 * The level name drawn on the front of a short cylinder. The drawing is only
 * decoration: the saved level is also there as ordinary, visually hidden text.
 * Render with `key={control.ownerKey}`.
 */
export function ThinkingLevelDial(props: { readonly control: ThinkingLevelControl }) {
  const { levels, value } = props.control;
  const currentIndex = levels.findIndex((level) => level.id === value);
  const dialRef = useRef<HTMLSpanElement | null>(null);
  const [widths, setWidths] = useState<ReadonlyArray<number>>([]);

  // The button fits the level it names, but holds the widest level while in
  // use, so it cannot shrink away from under the pointer.
  useLayoutEffect(() => {
    const faces = [
      ...(dialRef.current?.querySelectorAll<HTMLElement>(".cafe-thinking-dial-face") ?? []),
    ];
    const measure = () => {
      const next = faces.map((face) => face.offsetWidth);
      setWidths((previous) =>
        previous.length === next.length && previous.every((width, index) => width === next[index])
          ? previous
          : next,
      );
    };
    measure();
    // Interface size and late font loading change these without a render.
    const observer = new ResizeObserver(measure);
    for (const face of faces) observer.observe(face);
    return () => observer.disconnect();
  }, []);

  return (
    <span
      ref={dialRef}
      className="cafe-thinking-dial"
      style={
        {
          "--thinking-dial-level": currentIndex,
          // Unset until measured: a first width of zero would animate open.
          ...(widths.length > 0
            ? {
                "--thinking-dial-width": `${widths[currentIndex] ?? 0}px`,
                "--thinking-dial-widest": `${Math.max(...widths)}px`,
              }
            : {}),
        } as CSSProperties
      }
    >
      <span className="sr-only" data-compact-composer-controls-label="true">
        {levels[currentIndex]?.label}
      </span>
      {levels.map((level, index) => (
        <span
          key={level.id}
          className="cafe-thinking-dial-face"
          style={{ "--thinking-dial-face": index } as CSSProperties}
          data-label={level.label}
        />
      ))}
    </span>
  );
}
